// @ts-check
'use strict';

const path = require('path');
const log = require('./log');
const { createRecoverableJsonStore } = require('./json-store');

const MAX_ENTRIES = 5000;

function defaultBotContactNamesPath(env = process.env) {
  if (env && env.BOT_CONTACT_NAMES_PATH) return env.BOT_CONTACT_NAMES_PATH;
  return path.join(process.cwd(), 'bot-contact-names.json');
}

function contactKeys(contact, digits, extraIds = []) {
  const keys = [];
  const seen = new Set();
  const push = (value) => {
    const k = value == null ? '' : String(value).trim();
    if (!k || seen.has(k)) return;
    seen.add(k);
    keys.push(k);
  };
  const id = contact && contact.id && (contact.id._serialized || (typeof contact.id === 'string' ? contact.id : null));
  push(id);
  const phone = digits == null ? '' : String(digits).replace(/\D/g, '');
  if (phone) push(`${phone}@c.us`);
  const extras = Array.isArray(extraIds) ? extraIds : [extraIds];
  for (const extra of extras) push(extra);
  return keys;
}

function parseNames(raw) {
  const entries = raw && raw.namesById;
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) {
    return /** @type {Array<[string, string]>} */ ([]);
  }
  return Object.entries(entries).filter(([key, name]) => key && typeof name === 'string');
}

/**
 * WhatsApp contacts whose name this bot wrote, keyed by contact id (an `@lid`
 * id included) and by the resolved phone JID, with the name it wrote. A contact
 * the user saved under the same text is not in here, so it keeps the
 * saved-contact protection.
 */
/** @param {{ filePath?: string | null }} [options] */
function createBotContactNames({ filePath = null } = {}) {
  const pathName = filePath || null;
  /** @type {Map<string, string>} */
  const namesById = new Map();
  /** @type {Set<string>} */
  const forgottenWhileDegraded = new Set();

  const store = createRecoverableJsonStore({
    filePath: pathName,
    label: 'bot-contact-names',
    parse: parseNames,
    empty: () => /** @type {Array<[string, string]>} */ ([]),
    mergeRecovered(diskEntries) {
      const inMemory = [...namesById.entries()];
      namesById.clear();
      for (const [k, v] of diskEntries) {
        if (!forgottenWhileDegraded.has(k)) namesById.set(k, v);
      }
      for (const [k, v] of inMemory) {
        namesById.delete(k);
        namesById.set(k, v);
      }
      while (namesById.size > MAX_ENTRIES) {
        namesById.delete(namesById.keys().next().value);
      }
      forgottenWhileDegraded.clear();
    },
  });

  if (pathName) {
    for (const [k, v] of store.load().state.slice(-MAX_ENTRIES)) namesById.set(k, v);
  }

  function persist() {
    store.write(() => {
      while (namesById.size > MAX_ENTRIES) {
        namesById.delete(namesById.keys().next().value);
      }
      return { namesById: Object.fromEntries(namesById) };
    });
  }

  return {
    path: pathName,
    /**
     * @param {any} contact
     * @param {any} digits
     * @param {string} name
     * @param {{ extraIds?: any }} [options]
     */
    record(contact, digits, name, { extraIds = [] } = {}) {
      const keys = contactKeys(contact, digits, extraIds);
      const written = typeof name === 'string' ? name.trim() : '';
      if (!keys.length || !written) return;
      store.recover();
      for (const key of keys) {
        forgottenWhileDegraded.delete(key);
        namesById.delete(key);
        namesById.set(key, written);
      }
      while (namesById.size > MAX_ENTRIES) {
        namesById.delete(namesById.keys().next().value);
      }
      try {
        persist();
      } catch (err) {
        log.warn('failed to save bot contact names', { error: err && err.message ? err.message : String(err) });
      }
    },
    /**
     * @param {any} contact
     * @param {any} digits
     * @param {{ extraIds?: any }} [options]
     */
    forget(contact, digits, { extraIds = [] } = {}) {
      store.recover();
      const allKeys = contactKeys(contact, digits, extraIds);
      const keys = allKeys.filter((key) => namesById.has(key));
      if (store.isDegraded()) {
        for (const key of allKeys) forgottenWhileDegraded.add(key);
      }
      if (!keys.length) return;
      for (const key of keys) namesById.delete(key);
      try {
        persist();
      } catch (err) {
        log.warn('failed to save bot contact names', { error: err && err.message ? err.message : String(err) });
      }
    },
    /** True when the bot last wrote this name for this number, without a contact lookup. */
    wroteForNumber(digits, name) {
      store.recover();
      const phone = digits == null ? '' : String(digits).replace(/\D/g, '');
      return Boolean(phone) && Boolean(name) && namesById.get(`${phone}@c.us`) === name;
    },
    /** True while the live name is still the one the bot wrote for this contact. */
    wrote(contact) {
      store.recover();
      const name = contact && typeof contact.name === 'string' ? contact.name.trim() : '';
      return Boolean(name) && contactKeys(contact).some((key) => namesById.get(key) === name);
    },
  };
}

module.exports = {
  createBotContactNames,
  defaultBotContactNamesPath,
};
