// @ts-check
'use strict';

function extractDigits(input) {
  if (input == null) return '';
  const digits = String(input).replace(/\D/g, '');
  if (digits.startsWith('00') && digits.length > 2) {
    return digits.slice(2);
  }
  return digits;
}

function isLidId(id) {
  if (id == null) return false;
  const s = String(id);
  return s.endsWith('@lid') || s.includes('@lid');
}

function isLidObject(value) {
  if (!value || typeof value !== 'object') return false;
  return value.server === 'lid' || isLidId(value._serialized);
}

/**
 * An alias can extend owner protection only when the bridge explicitly pairs
 * both JIDs for this query. A contact's number or the digits of a LID are not
 * evidence of the pairing. Ambiguous results grant no automatic authority.
 * @returns {Promise<{alias: string|null, conflict: boolean}>}
 */
async function verifiedChatAlias(client, chatId) {
  const unknown = { alias: null, conflict: false };
  const phone = /^\d+@c\.us$/;
  const lid = /^[^@\s]+@lid$/;
  if (typeof client?.resolveLidMappings !== 'function' || (!phone.test(chatId) && !lid.test(chatId))) return unknown;
  try {
    const mappings = await client.resolveLidMappings([chatId]);
    if (!Array.isArray(mappings) || !mappings.length) return unknown;
    const aliases = new Set();
    for (const pair of mappings) {
      if (typeof pair?.lid !== 'string' || !lid.test(pair.lid) ||
          typeof pair?.pn !== 'string' || !phone.test(pair.pn) ||
          (pair.lid !== chatId && pair.pn !== chatId)) {
        return { alias: null, conflict: true };
      }
      aliases.add(pair.lid === chatId ? pair.pn : pair.lid);
    }
    if (aliases.size !== 1) return { alias: null, conflict: true };
    return { alias: aliases.values().next().value, conflict: false };
  } catch {
    return unknown;
  }
}

/**
 * Prefer a real phone JID when either id already has one.
 * A chat `@lid` paired with a contact `@c.us` (or the reverse) must not
 * throw the phone away and depend on a second lookup.
 */
function phoneLookupId(chatId, contactId) {
  if (contactId && !isLidId(contactId)) return contactId;
  if (chatId && !isLidId(chatId)) return chatId;
  return chatId || contactId || null;
}

function contactIdIsLid(contact) {
  if (!contact) return false;
  const id = contact.id;
  if (typeof id === 'string') return isLidId(id);
  return isLidObject(id);
}

function phoneFromLidMapping(mapping) {
  if (mapping == null) return null;
  const list = Array.isArray(mapping) ? mapping : [mapping];
  for (const item of list) {
    const candidates = [];
    if (typeof item === 'string') candidates.push(item);
    else if (item && typeof item === 'object') {
      candidates.push(item.pn, item.phone, item.phoneNumber, item.wid);
      if (!isLidObject(item)) {
        candidates.push(item._serialized, item.user);
      }
      if (item.id && typeof item.id === 'object') {
        if (!isLidObject(item.id)) {
          candidates.push(item.id._serialized, item.id.user);
        }
      } else if (!isLidObject(item)) {
        candidates.push(item.id);
      }
    }
    for (const c of candidates) {
      if (c == null) continue;
      if (typeof c === 'object') {
        const nested = c._serialized || c.user;
        if (nested && !isLidId(nested)) return String(nested);
        continue;
      }
      const s = String(c);
      if (!s || isLidId(s)) continue;
      return s;
    }
  }
  return null;
}

/**
 * Resolve a WhatsApp id to real phone digits.
 * Never uses @lid digits as a phone number.
 */
async function resolveRealNumber(client, chatOrContactId, contact) {
  const rawId =
    chatOrContactId ||
    (contact && (contact.id?._serialized || contact.number || contact.id));

  if (!isLidId(rawId)) {
    // contact.number on a @lid contact (or rewritten getContactModel) can be LID digits.
    const rawStr = rawId == null ? '' : String(rawId);
    const rawIsPhoneJid = /@(?:c\.us|s\.whatsapp\.net)$/i.test(rawStr);
    const contactServerIsPhone =
      contact &&
      contact.id &&
      typeof contact.id === 'object' &&
      (contact.id.server === 'c.us' || contact.id.server === 's.whatsapp.net');
    const fromContact =
      contactIdIsLid(contact) || rawIsPhoneJid
        ? (rawStr || (contactServerIsPhone ? contact.id.user : ''))
        : ((contact && (contact.number || contact.id?.user)) || rawStr);
    const digits = extractDigits(fromContact);
    if (!digits) {
      return {
        digits: null,
        unresolvedLid: false,
        source: 'wid',
        rawId: rawId || null,
      };
    }
    return {
      digits,
      unresolvedLid: false,
      source: 'wid',
      rawId: rawId || null,
    };
  }

  const resolveLid =
    client && typeof client.resolveLidMappings === 'function'
      ? (id) => client.resolveLidMappings([id])
      : null;

  if (!resolveLid) {
    return {
      digits: null,
      unresolvedLid: true,
      source: 'lid',
      rawId,
    };
  }

  try {
    const mapping = await resolveLid(rawId);
    const phone = phoneFromLidMapping(mapping);
    if (!phone || isLidId(phone)) {
      return { digits: null, unresolvedLid: true, source: 'lid', rawId };
    }
    const digits = extractDigits(phone);
    if (!digits) {
      return { digits: null, unresolvedLid: true, source: 'lid', rawId };
    }
    return {
      digits,
      unresolvedLid: false,
      source: 'lid_resolved',
      rawId,
    };
  } catch {
    return { digits: null, unresolvedLid: true, source: 'lid', rawId };
  }
}

module.exports = {
  extractDigits,
  isLidId,
  verifiedChatAlias,
  phoneLookupId,
  phoneFromLidMapping,
  resolveRealNumber,
};
