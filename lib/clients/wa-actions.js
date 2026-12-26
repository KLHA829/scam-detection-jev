'use strict';

const { isUnsavedContact } = require('../core/block-policy');

/**
 * @typedef {Object} ContactActionOptions
 * @property {any} [client]
 * @property {any} [contact]
 * @property {any} [chat]
 * @property {string|number|null} [digits]
 * @property {string|null} [contactName]
 * @property {string|null} [blockContactName]
 * @property {boolean} [renamed]
 * @property {boolean|null} [savedContact]
 * @property {() => Promise<any>} [pause]
 * @property {() => Promise<any>} [refreshUnsavedContact]
 * @property {(chat?: any) => Promise<any>} [refreshContact]
 * @property {() => Promise<boolean>|boolean} [canRenameContact]
 * @property {any} [botContactNames]
 * @property {string[]} [extraIds]
 * @property {() => boolean} [isCurrent]
 * @property {() => Promise<boolean>} [canUnblockNow]
 * @property {boolean} [unmute]
 */

/**
 * @typedef {Object} BlockAndRenameResult
 * @property {boolean} renamed
 * @property {boolean} blocked
 * @property {boolean} muted
 * @property {string[]} errors
 * @property {string} [skipped]
 */

/**
 * @typedef {Object} UnblockResult
 * @property {boolean} unblocked
 * @property {boolean} clearedRename
 * @property {boolean} unmuted
 * @property {string[]} errors
 * @property {string} [clearRenameSkipped]
 */

function saveNameFn(client) {
  if (!client || typeof client.saveContactName !== 'function') return null;
  return (phone, name) => client.saveContactName(phone, name);
}

function deleteNameFn(client) {
  if (!client || typeof client.deleteContactName !== 'function') return null;
  return (phone, expectedName) => client.deleteContactName(phone, expectedName);
}

function canBlock(client, contact) {
  if (!contact || !client) return false;
  if (typeof client.canBlockContact === 'function') {
    return client.canBlockContact(contact);
  }
  return typeof client.blockContact === 'function';
}

async function performBlock(client, contact) {
  await client.blockContact(contact);
}

function canUnblock(client, contact) {
  if (!contact || !client) return false;
  if (typeof client.canUnblockContact === 'function') {
    return client.canUnblockContact(contact);
  }
  return typeof client.unblockContact === 'function';
}

async function performUnblock(client, contact) {
  await client.unblockContact(contact);
}

/**
 * Block first, then save the reason as the WhatsApp contact name, then mute.
 * A failed block must not write the number into the address book: a saved
 * contact is never auto-blocked again. Archive stays with the caller.
 * syncToAddressbook stays false: the name shows inside WhatsApp, not the phone OS book.
 * @param {ContactActionOptions} [options]
 * @returns {Promise<BlockAndRenameResult>}
 */
async function blockAndRename({
  client,
  contact,
  chat,
  digits,
  contactName,
  pause,
  refreshUnsavedContact,
  canRenameContact,
  botContactNames,
  extraIds,
  isCurrent,
} = {}) {
  /** @type {BlockAndRenameResult} */
  const result = {
    renamed: false,
    blocked: false,
    muted: false,
    errors: [],
  };
  const wait = typeof pause === 'function' ? pause : async () => {};
  const phone = digits == null ? '' : String(digits).replace(/\D/g, '');

  if (!canBlock(client, contact)) {
    throw new Error('contact.block unavailable');
  }
  // Only automatic actions pass this lookup. Each paced write needs a fresh result.
  const stillUnsaved = async () => {
    if (!refreshUnsavedContact) return true;
    try {
      contact = await refreshUnsavedContact();
      return isUnsavedContact(contact, botContactNames);
    } catch {
      return false;
    }
  };
  await wait();
  if (!await stillUnsaved()) return { ...result, skipped: 'contact_not_unsaved' };
  if (typeof isCurrent === 'function' && !isCurrent()) return { ...result, skipped: 'stale' };
  await performBlock(client, contact);
  result.blocked = true;

  try {
    await wait();
  } catch (err) {
    result.errors.push(`pause:${err && err.message ? err.message : String(err)}`);
    return result;
  }
  // The block stands and is logged, but an edit or mode change stops the follow-up writes.
  if (typeof isCurrent === 'function' && !isCurrent()) return result;
  if (!await stillUnsaved()) return result;
  if (typeof isCurrent === 'function' && !isCurrent()) return result;
  const saveName = saveNameFn(client);
  if (phone && contactName && saveName) {
    try {
      if (
        (!canRenameContact || await canRenameContact()) &&
        (typeof isCurrent !== 'function' || isCurrent())
      ) {
        await saveName(phone, contactName);
        result.renamed = true;
        if (botContactNames) botContactNames.record(contact, phone, contactName, { extraIds });
      }
    } catch (err) {
      result.errors.push(`rename:${err && err.message ? err.message : String(err)}`);
    }
  } else if (!phone) {
    result.errors.push('rename:no_phone');
  } else if (!contactName) {
    result.errors.push('rename:no_name');
  }

  if (chat && client && typeof client.muteChat === 'function') {
    try {
      await wait();
      if (!await stillUnsaved()) return result;
      if (typeof isCurrent === 'function' && !isCurrent()) return result;
      result.muted = Boolean(await client.muteChat(chat));
    } catch (err) {
      result.errors.push(`mute:${err && err.message ? err.message : String(err)}`);
    }
  }

  return result;
}

/**
 * Unblock after operator confirmation. Does not unarchive. Deletes the address-book
 * entry only while it still has the exact bot-written block name.
 * @param {ContactActionOptions} [options]
 * @returns {Promise<UnblockResult>}
 */
async function unblockContact({
  client,
  contact,
  chat,
  digits,
  blockContactName,
  renamed,
  savedContact,
  pause,
  refreshContact,
  botContactNames,
  extraIds,
  canUnblockNow,
  unmute = true,
} = {}) {
  /** @type {UnblockResult} */
  const result = {
    unblocked: false,
    clearedRename: false,
    unmuted: false,
    errors: [],
  };
  const wait = typeof pause === 'function' ? pause : async () => {};
  const phone = digits == null ? '' : String(digits).replace(/\D/g, '');

  if (!canUnblock(client, contact)) {
    throw new Error('contact.unblock unavailable');
  }
  await wait();
  if (canUnblockNow && !await canUnblockNow()) return result;
  await performUnblock(client, contact);
  result.unblocked = true;

  const writtenName =
    typeof blockContactName === 'string' ? blockContactName.trim() : '';
  const readName = (entry) => entry && typeof entry.name === 'string' ? entry.name.trim() : '';
  const currentName = readName(contact);
  const botWrote = (entry) => Boolean(botContactNames && botContactNames.wrote(entry));
  const allowedToClear = (entry) =>
    entry?.contactsSynced !== false &&
    savedContact !== true &&
    (savedContact === false ||
      savedContact === undefined ||
      botWrote(entry));
  const canAttemptClear =
    savedContact !== true &&
    (allowedToClear(contact) ||
      Boolean(
        botContactNames &&
        typeof botContactNames.wroteForNumber === 'function' &&
        botContactNames.wroteForNumber(phone, writtenName),
      ));
  const shouldClearRename =
    Boolean(phone) &&
    canAttemptClear &&
    renamed !== false &&
    writtenName !== '' &&
    currentName === writtenName;
  if (writtenName && currentName !== writtenName) {
    result.clearRenameSkipped = 'name_mismatch';
  }
  if (shouldClearRename) {
    const deleteName = deleteNameFn(client);
    if (!deleteName) {
      result.errors.push('clear_rename:unavailable');
    } else {
      try {
        await wait();
        const latestContact = typeof refreshContact === 'function'
          ? await refreshContact(chat)
          : (client && typeof client.getChatContact === 'function'
              ? await client.getChatContact(chat)
              : contact);
        if (readName(latestContact) !== writtenName) {
          result.clearRenameSkipped = 'name_mismatch';
        } else if (!allowedToClear(latestContact)) {
          result.clearRenameSkipped = 'not_bot_written';
        } else {
          await deleteName(phone, writtenName);
          result.clearedRename = true;
          if (botContactNames) botContactNames.forget(latestContact || contact, phone, { extraIds });
        }
      } catch (err) {
        result.errors.push(`clear_rename:${err && err.message ? err.message : String(err)}`);
      }
    }
  }

  if (unmute && chat && client && typeof client.unmuteChat === 'function') {
    try {
      await wait();
      result.unmuted = Boolean(await client.unmuteChat(chat));
    } catch (err) {
      result.errors.push(`unmute:${err && err.message ? err.message : String(err)}`);
    }
  }

  return result;
}

/**
 * Name an unsaved sender with a warning label. Archive, block and mute stay off:
 * the chat stays where the user reads it. A saved contact keeps the name the user chose.
 * The verdict is rechecked after pacing, so an edit during the wait writes nothing.
 * @param {ContactActionOptions} [options]
 */
async function labelUnsavedContact({
  client,
  digits,
  contactName,
  pause,
  refreshUnsavedContact,
  botContactNames,
  extraIds,
  isCurrent,
} = {}) {
  const phone = digits == null ? '' : String(digits).replace(/\D/g, '');
  if (!phone) return { labelled: false, skipped: 'no_phone' };
  if (!contactName) return { labelled: false, skipped: 'no_name' };
  const saveName = saveNameFn(client);
  if (!saveName) {
    return { labelled: false, skipped: 'unavailable' };
  }
  if (typeof pause === 'function') await pause();
  const contact = typeof refreshUnsavedContact === 'function'
    ? await refreshUnsavedContact().catch(() => null)
    : null;
  if (!isUnsavedContact(contact, botContactNames)) return { labelled: false, skipped: 'contact_not_unsaved' };
  if (typeof contact.name === 'string' && contact.name.trim() === contactName) {
    return { labelled: false, skipped: 'already_labelled' };
  }
  if (typeof isCurrent === 'function' && !isCurrent()) return { labelled: false, skipped: 'stale' };
  await saveName(phone, contactName);
  if (botContactNames) botContactNames.record(contact, phone, contactName, { extraIds });
  return { labelled: true };
}

/**
 * Remove a pitch label once a later review finds the chat ordinary. Only a name this bot
 * wrote is deleted; a contact the user saved, even under the same text, is left alone.
 * The verdict and the name are rechecked after pacing.
 * @param {ContactActionOptions} [options]
 */
async function clearUnsavedContactLabel({
  client,
  digits,
  contactName,
  pause,
  refreshUnsavedContact,
  botContactNames,
  extraIds,
  isCurrent,
} = {}) {
  const phone = digits == null ? '' : String(digits).replace(/\D/g, '');
  if (!phone || !contactName || !botContactNames) return { cleared: false, skipped: 'unavailable' };
  const deleteName = deleteNameFn(client);
  if (!deleteName) {
    return { cleared: false, skipped: 'unavailable' };
  }
  const labelled = async () => {
    const contact = typeof refreshUnsavedContact === 'function'
      ? await refreshUnsavedContact().catch(() => null)
      : null;
    const name = contact && typeof contact.name === 'string' ? contact.name.trim() : '';
    return name === contactName && isUnsavedContact(contact, botContactNames) &&
      botContactNames.wrote(contact) ? contact : null;
  };
  if (!await labelled()) return { cleared: false, skipped: 'not_labelled' };
  if (typeof pause === 'function') await pause();
  const contact = await labelled();
  if (!contact) return { cleared: false, skipped: 'not_labelled' };
  if (typeof isCurrent === 'function' && !isCurrent()) return { cleared: false, skipped: 'stale' };
  await deleteName(phone, contactName);
  botContactNames.forget(contact, phone, { extraIds });
  return { cleared: true };
}

module.exports = {
  blockAndRename,
  clearUnsavedContactLabel,
  labelUnsavedContact,
  unblockContact,
};
