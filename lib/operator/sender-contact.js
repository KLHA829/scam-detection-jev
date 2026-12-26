// @ts-check
'use strict';

const { extractDigits, isLidId, phoneFromLidMapping } = require('../core/lid');
const { isOperatorSavedContact } = require('../core/block-policy');
const { serializedId } = require('./self-chat');

async function phoneContactId(client, lidId) {
  if (!client || typeof client.resolveLidMappings !== 'function') return null;
  const phone = phoneFromLidMapping(await client.resolveLidMappings([lidId]));
  const digits = phone && !isLidId(phone) ? extractDigits(phone) : '';
  return digits ? `${digits}@c.us` : null;
}

/**
 * The contact whose saved status counts for a sender. The address book is keyed
 * by phone number, while a contact read from a `@lid` id carries the LID
 * record's `isMyContact`, so a `@lid` sender is judged on its phone-number
 * contact unless the LID record already says saved. Resolves to null when the
 * phone-number contact cannot be read: the caller treats that as unknown.
 */
async function loadSenderContact(client, { senderId, contact, botContactNames }) {
  const contactId = serializedId(contact && contact.id);
  if (!isLidId(senderId) && !isLidId(contactId)) return contact;
  const lidSaved = isOperatorSavedContact(contact, botContactNames);
  try {
    const phoneId = await phoneContactId(client, isLidId(senderId) ? senderId : contactId);
    const readContact =
      client && typeof client.getContact === 'function'
        ? (id) => client.getContact(id)
        : null;
    if (!phoneId || !readContact) return lidSaved ? contact : null;
    const phoneContact = (await readContact(phoneId)) || null;
    if (contact?.contactsSynced === false && !lidSaved) {
      // A second lookup cannot retroactively verify the first one.
      return isOperatorSavedContact(phoneContact, botContactNames) ? phoneContact : null;
    }
    if (lidSaved) {
      const lidName = contact && typeof contact.name === 'string' ? contact.name.trim() : '';
      const phoneName = phoneContact && typeof phoneContact.name === 'string' ? phoneContact.name.trim() : '';
      if (phoneContact && botContactNames && botContactNames.wrote(phoneContact) && lidName && lidName === phoneName) {
        return phoneContact;
      }
      return contact;
    }
    return phoneContact;
  } catch {
    return lidSaved ? contact : null;
  }
}

module.exports = { loadSenderContact };
