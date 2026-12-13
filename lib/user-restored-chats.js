// @ts-check
'use strict';

const path = require('path');
const log = require('./log');
const { createRecoverableJsonStore } = require('./json-store');

const MAX_ENTRIES = 5000;

function defaultUserRestoredChatsPath(env = process.env) {
  if (env && env.USER_RESTORED_CHATS_PATH) return env.USER_RESTORED_CHATS_PATH;
  return path.join(process.cwd(), 'user-restored-chats.json');
}

function parseChatIds(raw) {
  const ids = raw && raw.chatIds;
  return Array.isArray(ids) ? ids.filter((id) => typeof id === 'string' && id) : [];
}

/**
 * 1:1 chats the user moved out of the archive. The user has overruled an
 * archive there, so model verdicts on that chat only alert the operator, as
 * for a saved contact.
 */
/** @param {{ filePath?: string | null }} [options] */
function createUserRestoredChats({ filePath = null } = {}) {
  const pathName = filePath || null;
  /** @type {Set<string>} */
  const chatIds = new Set();
  let dirty = false;

  const store = createRecoverableJsonStore({
    filePath: pathName,
    label: 'user-restored chats',
    parse: parseChatIds,
    empty: () => [],
    mergeRecovered(diskIds) {
      // Recovered disk IDs go first so newer restores in memory take precedence.
      const merged = new Set(diskIds);
      for (const id of chatIds) {
        merged.delete(id);
        merged.add(id);
      }
      while (merged.size > MAX_ENTRIES) {
        const oldest = merged.values().next().value;
        if (oldest === undefined) break;
        merged.delete(oldest);
      }
      chatIds.clear();
      for (const id of merged) chatIds.add(id);
    },
  });

  if (pathName) {
    for (const id of store.load().state.slice(-MAX_ENTRIES)) chatIds.add(id);
  }

  function persist() {
    store.write(() => ({ chatIds: [...chatIds] }));
  }

  return {
    path: pathName,
    /** @param {string | null | undefined} chatId */
    record(chatId) {
      const id = chatId == null ? '' : String(chatId);
      if (!id) return;
      store.recover();
      const alreadyPresent = chatIds.has(id);
      if (alreadyPresent && !dirty) return;
      if (!alreadyPresent) {
        chatIds.add(id);
        while (chatIds.size > MAX_ENTRIES) {
          const oldest = chatIds.values().next().value;
          if (oldest === undefined) break;
          chatIds.delete(oldest);
        }
      }
      try {
        persist();
        dirty = false;
      } catch (err) {
        dirty = true;
        log.warn('failed to save user-restored chats', { error: err && err.message ? err.message : String(err) });
      }
    },
    /** @param {string | null | undefined} chatId */
    has(chatId) {
      store.recover();
      return chatId != null && chatIds.has(String(chatId));
    },
  };
}

module.exports = {
  createUserRestoredChats,
  defaultUserRestoredChatsPath,
};
