// @ts-check
'use strict';

const path = require('path');
const { MAX_ACCOUNTS, normalizeAccountId } = require('./account-scope');
const { readJsonFile, createRecoverableJsonStore } = require('./json-store');

function defaultOperatorModePath(env = process.env) {
  if (env && env.OPERATOR_MODE_PATH) return env.OPERATOR_MODE_PATH;
  return path.join(process.cwd(), 'operator-mode.json');
}

function normalizeMode(value) {
  const mode = String(value || '').trim().toLowerCase();
  if (mode === 'auto' || mode === 'guided') return mode;
  return null;
}

const DEFAULT_SETUP_REMINDER_MS = 24 * 60 * 60 * 1000;
const DEFAULT_SETUP_REMINDER_MAX = 3;

function nonNegativeInt(value, fallback) {
  if (value == null || String(value).trim() === '') return fallback;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

function parseOperatorModeData(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  return raw;
}

function readOperatorModeState(filePath) {
  const res = readJsonFile(filePath, { mode: 0o600 });
  if (!res.ok) {
    return { data: null, transientError: Boolean(res.transient), unreadable: true };
  }
  const data = parseOperatorModeData(res.data);
  if (res.exists && data === null) {
    return { data: null, transientError: false, unreadable: true };
  }
  return { data, transientError: false, unreadable: false };
}

function readOperatorModeFile(filePath) {
  return readOperatorModeState(filePath).data;
}

function resolveOperatorModeFromRead(env, { data: stored, transientError, unreadable = false }) {
  const pinned = normalizeMode(env && env.OPERATOR_MODE);
  const unreadableState = Boolean(transientError || unreadable);
  const paused = unreadableState || stored?.paused === true;
  if (pinned) {
    return {
      mode: pinned,
      paused,
      needsSetup: false,
      pinned: true,
      transientError: Boolean(transientError),
      setupPollId: stored && stored.setupPollId ? String(stored.setupPollId) : null,
      reconfigurePollId:
        stored && stored.reconfigurePollId ? String(stored.reconfigurePollId) : null,
    };
  }
  if (transientError) {
    return {
      mode: 'guided',
      paused,
      needsSetup: false,
      pinned: false,
      transientError: true,
      setupPollId: null,
      reconfigurePollId: null,
    };
  }
  const saved = stored && (normalizeMode(stored.mode) || null);
  if (saved) {
    return {
      mode: saved,
      paused,
      byName: stored.byName === true,
      needsSetup: false,
      pinned: false,
      transientError: false,
      setupPollId: stored.setupPollId ? String(stored.setupPollId) : null,
      reconfigurePollId: stored.reconfigurePollId && stored.reconfigureOpen === true
        ? String(stored.reconfigurePollId)
        : null,
    };
  }
  return {
    mode: 'guided',
    paused,
    byName: stored?.byName === true,
    needsSetup: true,
    pinned: false,
    transientError: false,
    setupPollId: stored && stored.setupPollId ? String(stored.setupPollId) : null,
    reconfigurePollId:
      stored && stored.reconfigurePollId ? String(stored.reconfigurePollId) : null,
  };
}

/** @param {{ env?: NodeJS.ProcessEnv, filePath?: string | null }} [options] */
function resolveOperatorMode({ env = process.env, filePath = null } = {}) {
  const read = readOperatorModeState(filePath || defaultOperatorModePath(env));
  return resolveOperatorModeFromRead(env, read);
}

/** @param {{ env?: NodeJS.ProcessEnv, filePath?: string | null }} [options] */
function createOperatorState({ env = process.env, filePath = null } = {}) {
  const pathName = filePath || defaultOperatorModePath(env);
  // Standalone callers can still inspect an older flat file. A linked owner
  // must answer setup afresh if that file cannot prove whose choice it was.
  /** @type {string|null|undefined} */
  let accountId;
  function forOwner(data) {
    if (accountId === undefined) return data?.byAccount ? null : data;
    if (!accountId || !data?.byAccount || !Object.hasOwn(data.byAccount, accountId)) return null;
    return parseOperatorModeData(data.byAccount[accountId]);
  }
  let snapshot;
  const store = createRecoverableJsonStore({
    filePath: pathName,
    label: 'operator mode',
    parse: parseOperatorModeData,
    empty: () => null,
    writeOptions: { mode: 0o600, durable: true },
    mergeRecovered(diskData) {
      const recovered = resolveOperatorModeFromRead(env, { data: forOwner(diskData), transientError: false });
      snapshot = { ...recovered, paused: Boolean(recovered.paused || snapshot?.paused) };
    },
  });

  function reload() {
    const loaded = store.load();
    snapshot = resolveOperatorModeFromRead(env, {
      data: forOwner(loaded.state),
      transientError: loaded.transientError,
      unreadable: loaded.corrupt,
    });
    return snapshot;
  }

  snapshot = reload();

  function refresh() {
    store.recover();
    return snapshot;
  }

  function update(patch) {
    if (!store.recover()) {
      throw new Error('refusing to overwrite operator mode after transient read failure');
    }
    const read = store.read();
    if (read.transientError) {
      throw new Error('refusing to overwrite operator mode after transient read failure');
    }
    const diskBase = forOwner(read.state) || (snapshot.needsSetup ? {
      paused: Boolean(snapshot.paused),
    } : {
      mode: snapshot.mode,
      paused: Boolean(snapshot.paused),
      setupPollId: snapshot.setupPollId,
      reconfigurePollId: snapshot.reconfigurePollId,
    });
    const base =
      patch && Object.hasOwn(patch, 'paused')
        ? diskBase
        : { ...diskBase, paused: Boolean(diskBase.paused || snapshot?.paused) };
    const next = { ...base, ...patch };
    if (accountId) {
      const owners = new Map(Object.entries(read.state?.byAccount || {}));
      owners.delete(accountId);
      owners.set(accountId, next);
      store.write({ version: 2, byAccount: Object.fromEntries([...owners].slice(-MAX_ACCOUNTS)) });
    } else if (accountId === undefined && !read.state?.byAccount) {
      store.write(next);
    } else {
      throw new Error('operator account unavailable');
    }
    return reload();
  }

  return {
    path: pathName,
    setAccount(id) {
      const next = normalizeAccountId(id);
      if (next === accountId) return;
      accountId = next;
      reload();
    },
    snapshot() {
      return { ...refresh() };
    },
    mode() {
      return refresh().mode;
    },
    paused() {
      return refresh().paused === true;
    },
    pause() {
      const cur = refresh();
      if (cur.paused === true) {
        const read = store.read();
        const persisted = read.transientError ? null : forOwner(read.state);
        if (persisted?.paused === true) return snapshot;
      }
      return update({ paused: true, pausedAt: new Date().toISOString() });
    },
    resume() {
      if (refresh().paused !== true) return snapshot;
      return update({ paused: false, pausedAt: null });
    },
    needsSetup() {
      const cur = refresh();
      return cur.needsSetup && !cur.setupPollId;
    },
    awaitingChoice() {
      return Boolean(refresh().needsSetup);
    },
    pinned() {
      return refresh().pinned;
    },
    setupPollId() {
      return refresh().setupPollId;
    },
    reconfigurePollId() {
      return refresh().reconfigurePollId;
    },
    isSetupPoll(id) {
      if (!id) return false;
      const cur = refresh();
      const current = cur.reconfigurePollId || ((cur.needsSetup || cur.pinned) && cur.setupPollId);
      return id === current;
    },
    setupByName() {
      return Boolean(refresh().byName);
    },
    rememberSetupPoll(id) {
      if (!id) return refresh();
      if (!store.recover()) {
        throw new Error('refusing to overwrite operator mode after transient read failure');
      }
      if (snapshot.pinned || !snapshot.needsSetup) return snapshot;
      /** @type {Record<string, any>} */
      const patch = {
        setupPollId: String(id),
        byName: true,
        reconfigurePollId: null,
        reconfigureOpen: false,
        setupPollAt: new Date().toISOString(),
        setupReminders: 0,
        mode: null,
      };
      return update(patch);
    },
    rememberReconfigurePoll(id) {
      if (!id) return refresh();
      if (!store.recover()) {
        throw new Error('refusing to overwrite operator mode after transient read failure');
      }
      if (snapshot.pinned) return snapshot;
      return update({ reconfigurePollId: String(id), reconfigureOpen: true, byName: true });
    },
    /** The poll a first-run answer belongs to, or null once a mode is chosen or pinned. */
    pendingSetupPollId() {
      const cur = refresh();
      if (!cur.needsSetup) return null;
      return cur.reconfigurePollId || cur.setupPollId;
    },
    /**
     * True when the first-run poll has sat unanswered for SETUP_REMINDER_MS
     * (default 24h; 0 disables) and fewer than SETUP_REMINDER_MAX (default 3)
     * reminders were sent. A poll stored without a send time starts its clock now.
     * @param {number} [now]
     */
    setupReminderDue(now = Date.now()) {
      const cur = refresh();
      if (!cur.needsSetup || !cur.setupPollId) return false;
      const intervalMs = nonNegativeInt(env && env.SETUP_REMINDER_MS, DEFAULT_SETUP_REMINDER_MS);
      const max = nonNegativeInt(env && env.SETUP_REMINDER_MAX, DEFAULT_SETUP_REMINDER_MAX);
      if (intervalMs === 0 || max === 0) return false;
      const read = store.read();
      if (read.transientError) return false;
      const stored = forOwner(read.state) || {};
      if (nonNegativeInt(stored.setupReminders, 0) >= max) return false;
      const since = Date.parse(stored.setupRemindedAt || stored.setupPollAt || '');
      if (!Number.isFinite(since)) {
        update({ setupPollAt: new Date(now).toISOString() });
        return false;
      }
      return now - since >= intervalMs;
    },
    /** @param {number} [now] */
    noteSetupReminder(now = Date.now()) {
      const cur = refresh();
      if (!cur.needsSetup || !cur.setupPollId) return cur;
      const read = store.read();
      if (read.transientError) {
        throw new Error('refusing to overwrite operator mode after transient read failure');
      }
      const stored = forOwner(read.state) || {};
      return update({
        setupRemindedAt: new Date(now).toISOString(),
        setupReminders: nonNegativeInt(stored.setupReminders, 0) + 1,
      });
    },
    clearSetupPoll() {
      const cur = refresh();
      if (cur.pinned || (!cur.reconfigurePollId && !(cur.needsSetup && cur.setupPollId))) {
        return cur;
      }
      return update({
        setupPollId: cur.needsSetup ? null : cur.setupPollId,
        reconfigurePollId: null,
        reconfigureOpen: false,
        setupPollAt: null,
        setupRemindedAt: null,
        setupReminders: 0,
      });
    },
    choose(mode) {
      const next = normalizeMode(mode);
      if (!next) throw new Error('invalid operator mode');
      if (refresh().pinned) return snapshot;
      return update({
        mode: next,
        reconfigurePollId: null,
        reconfigureOpen: false,
        chosenAt: new Date().toISOString(),
      });
    },
  };
}

module.exports = {
  defaultOperatorModePath,
  normalizeMode,
  readOperatorModeFile,
  resolveOperatorMode,
  createOperatorState,
};
