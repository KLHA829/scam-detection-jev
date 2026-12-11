// @ts-check
'use strict';

const path = require('path');
const { readJsonFile, writeJsonFileAtomic } = require('./json-store');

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

function readOperatorModeState(filePath) {
  const res = readJsonFile(filePath);
  if (!res.ok) {
    return { data: null, transientError: Boolean(res.transient) };
  }
  const raw = res.data;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { data: null, transientError: false };
  }
  return { data: raw, transientError: false };
}

function readOperatorModeFile(filePath) {
  return readOperatorModeState(filePath).data;
}

function writeOperatorModeFile(filePath, data) {
  writeJsonFileAtomic(filePath, data);
}

/** @param {{ env?: NodeJS.ProcessEnv, filePath?: string | null }} [options] */
function resolveOperatorMode({ env = process.env, filePath = null } = {}) {
  const pinned = normalizeMode(env && env.OPERATOR_MODE);
  const stored = readOperatorModeFile(filePath || defaultOperatorModePath(env));
  if (pinned) {
    return {
      mode: pinned,
      needsSetup: false,
      pinned: true,
      setupPollId: stored && stored.setupPollId ? String(stored.setupPollId) : null,
      reconfigurePollId:
        stored && stored.reconfigurePollId ? String(stored.reconfigurePollId) : null,
    };
  }
  const saved = stored && normalizeMode(stored.mode);
  if (saved) {
    return {
      mode: saved,
      needsSetup: false,
      pinned: false,
      setupPollId: stored.setupPollId ? String(stored.setupPollId) : null,
      reconfigurePollId: stored.reconfigurePollId
        ? String(stored.reconfigurePollId)
        : null,
    };
  }
  return {
    mode: 'auto',
    needsSetup: true,
    pinned: false,
    setupPollId: stored && stored.setupPollId ? String(stored.setupPollId) : null,
    reconfigurePollId:
      stored && stored.reconfigurePollId ? String(stored.reconfigurePollId) : null,
  };
}

/** @param {{ env?: NodeJS.ProcessEnv, filePath?: string | null }} [options] */
function createOperatorState({ env = process.env, filePath = null } = {}) {
  const pathName = filePath || defaultOperatorModePath(env);
  let snapshot = resolveOperatorMode({ env, filePath: pathName });

  function reload() {
    snapshot = resolveOperatorMode({ env, filePath: pathName });
    return snapshot;
  }

  function update(patch) {
    const read = readOperatorModeState(pathName);
    if (read.transientError) {
      throw new Error('refusing to overwrite operator mode after transient read failure');
    }
    const base = read.data || (snapshot.needsSetup ? {} : {
      mode: snapshot.mode,
      setupPollId: snapshot.setupPollId,
      reconfigurePollId: snapshot.reconfigurePollId,
    });
    writeOperatorModeFile(pathName, { ...base, ...patch });
    return reload();
  }

  return {
    path: pathName,
    snapshot() {
      return { ...snapshot };
    },
    mode() {
      return snapshot.mode;
    },
    needsSetup() {
      return snapshot.needsSetup && !snapshot.setupPollId;
    },
    awaitingChoice() {
      return Boolean(snapshot.needsSetup);
    },
    pinned() {
      return snapshot.pinned;
    },
    setupPollId() {
      return snapshot.setupPollId;
    },
    reconfigurePollId() {
      return snapshot.reconfigurePollId;
    },
    isSetupPoll(id) {
      if (!id) return false;
      const current = snapshot.reconfigurePollId || snapshot.setupPollId;
      return id === current;
    },
    rememberSetupPoll(id) {
      if (!id || snapshot.pinned) return snapshot;
      /** @type {Record<string, any>} */
      const patch = {
        setupPollId: String(id),
        reconfigurePollId: null,
        setupPollAt: new Date().toISOString(),
        setupReminders: 0,
      };
      if (snapshot.needsSetup) patch.mode = null;
      return update(patch);
    },
    rememberReconfigurePoll(id) {
      if (!id || snapshot.pinned) return snapshot;
      return update({ reconfigurePollId: String(id) });
    },
    /** The poll a first-run answer belongs to, or null once a mode is chosen or pinned. */
    pendingSetupPollId() {
      if (!snapshot.needsSetup) return null;
      return snapshot.reconfigurePollId || snapshot.setupPollId;
    },
    /**
     * True when the first-run poll has sat unanswered for SETUP_REMINDER_MS
     * (default 24h; 0 disables) and fewer than SETUP_REMINDER_MAX (default 3)
     * reminders were sent. A poll stored without a send time starts its clock now.
     * @param {number} [now]
     */
    setupReminderDue(now = Date.now()) {
      if (!snapshot.needsSetup || !snapshot.setupPollId) return false;
      const intervalMs = nonNegativeInt(env && env.SETUP_REMINDER_MS, DEFAULT_SETUP_REMINDER_MS);
      const max = nonNegativeInt(env && env.SETUP_REMINDER_MAX, DEFAULT_SETUP_REMINDER_MAX);
      if (intervalMs === 0 || max === 0) return false;
      const stored = readOperatorModeFile(pathName) || {};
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
      if (!snapshot.needsSetup || !snapshot.setupPollId) return snapshot;
      const stored = readOperatorModeFile(pathName) || {};
      return update({
        setupRemindedAt: new Date(now).toISOString(),
        setupReminders: nonNegativeInt(stored.setupReminders, 0) + 1,
      });
    },
    clearSetupPoll() {
      if (snapshot.pinned || !snapshot.needsSetup || (!snapshot.setupPollId && !snapshot.reconfigurePollId)) {
        return snapshot;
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
      if (snapshot.pinned) return snapshot;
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
