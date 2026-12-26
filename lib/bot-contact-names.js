// @ts-check
'use strict';

const path = require('path');
const log = require('./log');
const { createDbStateStore } = require('./store/db');
const { createAccountPartition, normalizeAccountId } = require('./store/account');

const MAX_ENTRIES = 5000;

function defaultBotContactNamesPath(env = process.env) {
  if (env && env.BOT_CONTACT_NAMES_PATH) return env.BOT_CONTACT_NAMES_PATH;
  return path.join(process.cwd(), 'bot-contact-names.json');
}

function contactKeys(contact, digits, extraIds = []) {
  const keys = [];
  /** @type {Set<string> | null} */
  let seen = null;
  const push = (value) => {
    const k = value == null ? '' : String(value).trim();
    if (!k) return;
    if (keys.length === 0) {
      keys.push(k);
      return;
    }
    if (!seen) {
      if (keys[0] === k) return;
      seen = new Set(keys);
    }
    if (seen.has(k)) return;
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
const LEGACY_CORRUPT_KEY = 'legacy_corrupt:bot-contact-names';

function readNamesRaw(db) {
  const rows = db.prepare(
    'SELECT account_id, contact_key, name FROM bot_contact_names ORDER BY seq ASC, rowid ASC',
  ).all();
  /** @type {Record<string, any>} */
  const byAccount = {};
  /** @type {Record<string, string>} */
  const flat = {};
  let hasNamed = false;
  for (const row of rows) {
    const accountId = row.account_id == null ? '' : String(row.account_id);
    const entry = /** @type {[string, string]} */ ([String(row.contact_key), String(row.name)]);
    if (!accountId) {
      flat[entry[0]] = entry[1];
    } else {
      hasNamed = true;
      if (!byAccount[accountId]) byAccount[accountId] = { namesById: {} };
      byAccount[accountId].namesById[entry[0]] = entry[1];
    }
  }
  if (hasNamed) return { version: 2, byAccount };
  return { namesById: flat };
}

function writeNamesRaw(db, raw) {
  db.prepare('DELETE FROM bot_contact_names').run();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const stmt = db.prepare(
    'INSERT INTO bot_contact_names (account_id, contact_key, name, seq) VALUES (?, ?, ?, ?)',
  );
  let seq = 0;
  const writeBucket = (accountId, bucket) => {
    const entries = parseNames(bucket);
    for (const [key, name] of entries) {
      seq += 1;
      stmt.run(accountId, key, name, seq);
    }
  };
  if (raw.byAccount && typeof raw.byAccount === 'object' && !Array.isArray(raw.byAccount)) {
    for (const [rawId, bucket] of Object.entries(raw.byAccount)) {
      const accountId = normalizeAccountId(rawId);
      if (!accountId) continue;
      writeBucket(accountId, bucket);
    }
  } else {
    writeBucket('', raw);
  }
}

/** @param {{ filePath?: string | null, stateDb?: any, onCorrupt?: (reason: string) => any }} [options] */
function createBotContactNames({ filePath = null, stateDb = null, onCorrupt } = {}) {

  function trimBucket(bucket) {
    while (bucket.namesById.size > MAX_ENTRIES) {
      bucket.namesById.delete(bucket.namesById.keys().next().value);
    }
  }

  const partition = createAccountPartition({
    createBucket: () => ({
      /** @type {Map<string, string>} */
      namesById: new Map(),
      /** @type {Set<string>} */
      forgottenWhileDegraded: new Set(),
    }),
    isEmpty: (bucket) => bucket.namesById.size === 0,
    parseBucket: parseNames,
    applyParsed(bucket, entries) {
      for (const [k, v] of entries.slice(-MAX_ENTRIES)) bucket.namesById.set(k, v);
    },
    mergeRecoveredBucket(bucket, diskEntries) {
      const inMemory = [...bucket.namesById.entries()];
      bucket.namesById.clear();
      for (const [k, v] of diskEntries) {
        if (!bucket.forgottenWhileDegraded.has(k)) bucket.namesById.set(k, v);
      }
      for (const [k, v] of inMemory) {
        bucket.namesById.delete(k);
        bucket.namesById.set(k, v);
      }
      trimBucket(bucket);
      bucket.forgottenWhileDegraded.clear();
    },
    serializeBucket(bucket) {
      trimBucket(bucket);
      return { namesById: Object.fromEntries(bucket.namesById) };
    },
  });

  const store = createDbStateStore({
    stateDb,
    dbPath: filePath,
    label: 'bot-contact-names',
    onCorrupt,
    legacyCorruptKey: LEGACY_CORRUPT_KEY,
    readRaw: readNamesRaw,
    parse: partition.parse,
    empty: partition.empty,
    writeRaw: writeNamesRaw,
    mergeRecovered: partition.mergeRecovered,
  });
  const pathName = store.path;

  partition.loadState(store.load().state);

  function persist() {
    store.write(() => partition.serialize());
  }

  return {
    path: pathName,
    accountId() {
      store.recover();
      return partition.accountId();
    },
    /** @param {string | null | undefined} nextAccountId */
    setAccount(nextAccountId) {
      store.recover();
      const { migrated } = partition.setAccount(nextAccountId);
      if (migrated && !store.isCorrupt()) {
        try {
          persist();
        } catch (err) {
          log.warn('failed to save bot contact names', { error: err && err.message ? err.message : String(err) });
        }
      }
    },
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
      if (store.isCorrupt()) return;
      const bucket = partition.writeBucket();
      if (!bucket) return;
      for (const key of keys) {
        bucket.forgottenWhileDegraded.delete(key);
        bucket.namesById.delete(key);
        bucket.namesById.set(key, written);
      }
      trimBucket(bucket);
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
      if (store.isCorrupt()) return;
      const bucket = partition.writeBucket();
      if (!bucket) return;
      const allKeys = contactKeys(contact, digits, extraIds);
      const keys = allKeys.filter((key) => bucket.namesById.has(key));
      if (store.isDegraded()) {
        for (const key of allKeys) bucket.forgottenWhileDegraded.add(key);
      }
      if (!keys.length) return;
      for (const key of keys) bucket.namesById.delete(key);
      try {
        persist();
      } catch (err) {
        log.warn('failed to save bot contact names', { error: err && err.message ? err.message : String(err) });
      }
    },
    /** True when the bot last wrote this name for this number, without a contact lookup. */
    wroteForNumber(digits, name) {
      store.recover();
      const bucket = partition.readBucket();
      if (!bucket) return false;
      const phone = digits == null ? '' : String(digits).replace(/\D/g, '');
      return Boolean(phone) && Boolean(name) && bucket.namesById.get(`${phone}@c.us`) === name;
    },
    /** True while the live name is still the one the bot wrote for this contact. */
    wrote(contact) {
      store.recover();
      const bucket = partition.readBucket();
      if (!bucket) return false;
      const name = contact && typeof contact.name === 'string' ? contact.name.trim() : '';
      return Boolean(name) && contactKeys(contact).some((key) => bucket.namesById.get(key) === name);
    },
  };
}

module.exports = {
  createBotContactNames,
  defaultBotContactNamesPath,
};
