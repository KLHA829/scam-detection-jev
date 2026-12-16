// @ts-check
'use strict';

const path = require('path');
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
  const res = readJsonFile(filePath);
  if (!res.ok) {
    return { data: null, transientError: Boolean(res.transient) };
  }
  return { data: parseOperatorModeData(res.data), transientError: false };
}

function readOperatorModeFile(filePath) {
  return readOperatorModeState(filePath).data;
}

function resolveOperatorModeFromRead(env, { data: stored, transientError }) {
  const pinned = normalizeMode(env && env.OPERATOR_MODE);
  if (pinned) {
    return {
      mode: pinned,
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
      needsSetup: false,
      pinned: false,
      transientError: true,
      setupPollId: null,
      reconfigurePollId: null,
    };
  }
  const saved = stored && (normalizeMode(stored.mode) || null);
  // A corrupt file lost the operator's choice: ask first until they choose again.
  const unchosen = stored && stored.unchosenMode === 'guided' ? 'guided' : 'auto';
  if (saved) {
    return {
      mode: saved,
      needsSetup: false,
      pinned: false,
      transientError: false,
      setupPollId: stored.setupPollId ? String(stored.setupPollId) : null,
      reconfigurePollId: stored.reconfigurePollId
        ? String(stored.reconfigurePollId)
        : null,
    };
  }
  return {
    mode: unchosen,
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
  let snapshot;
  const store = createRecoverableJsonStore({
    filePath: pathName,
    label: 'operator mode',
    parse: parseOperatorModeData,
    empty: () => null,
    mergeRecovered(diskData) {
      snapshot = resolveOperatorModeFromRead(env, { data: diskData, transientError: false });
    },
  });

  function reload() {
    let loaded = store.load();
    // The file is left as is; the marker is saved with the next update.
    if (loaded.exists && !loaded.transientError && !loaded.state) {
      loaded = { ...loaded, state: { unchosenMode: 'guided' } };
    }
    snapshot = resolveOperatorModeFromRead(env, {
      data: loaded.state,
      transientError: loaded.transientError,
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
    const unchosen = snapshot.needsSetup && snapshot.mode === 'guided' ? { unchosenMode: 'guided' } : {};
    const base = read.state || (snapshot.needsSetup ? unchosen : {
      mode: snapshot.mode,
      setupPollId: snapshot.setupPollId,
      reconfigurePollId: snapshot.reconfigurePollId,
    });
    store.write({ ...base, ...patch });
    return reload();
  }

  return {
    path: pathName,
    snapshot() {
      return { ...refresh() };
    },
    mode() {
      return refresh().mode;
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
      const current = cur.reconfigurePollId || cur.setupPollId;
      return id === current;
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
        reconfigurePollId: null,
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
      return update({ reconfigurePollId: String(id) });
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
      const stored = read.state || {};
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
      const stored = read.state || {};
      return update({
        setupRemindedAt: new Date(now).toISOString(),
        setupReminders: nonNegativeInt(stored.setupReminders, 0) + 1,
      });
    },
    clearSetupPoll() {
      const cur = refresh();
      if (cur.pinned || !cur.needsSetup || (!cur.setupPollId && !cur.reconfigurePollId)) {
        return cur;
      }
      return update({
        setupPollId: null,
        reconfigurePollId: null,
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
