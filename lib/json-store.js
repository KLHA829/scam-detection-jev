// @ts-check
'use strict';

const fs = require('fs');
const path = require('path');
const log = require('./log');

const RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}

function renameWithRetry(tmpPath, filePath, maxAttempts = 5) {
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      fs.renameSync(tmpPath, filePath);
      return;
    } catch (err) {
      if (!err || !RETRY_CODES.has(err.code) || attempt >= maxAttempts) {
        throw err;
      }
      sleepSync(15 * attempt);
    }
  }
}

/**
 * Strip any source excerpt from a `JSON.parse` error message. Newer Node
 * versions embed snippets of the malformed JSON body (which may contain raw
 * names or message text) in `err.message`, so only keep numeric location data.
 * @param {any} err
 * @returns {string}
 */
function safeJsonParseErrorMessage(err) {
  const message = err && typeof err.message === 'string' ? err.message : '';
  const location = message.match(/\bat position (\d+)(?: \(line (\d+) column (\d+)\))?/);
  if (location) {
    const line = location[2] ? ` (line ${location[2]} column ${location[3]})` : '';
    return `invalid JSON at position ${location[1]}${line}`;
  }
  return 'invalid JSON';
}

function backupCorruptFile(filePath) {
  const backup = `${filePath}.corrupt.${Date.now()}`;
  try {
    if (!fs.existsSync(backup)) fs.copyFileSync(filePath, backup);
  } catch {}
}

/**
 * Read a JSON state file while distinguishing missing files (`ENOENT`) from
 * corrupt JSON (`SyntaxError`) or transient I/O failures (`EBUSY`/`EPERM`).
 */
function readJsonFile(filePath) {
  let rawText;
  try {
    rawText = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { ok: true, exists: false, corrupt: false, transient: false, data: null, error: null };
    }
    log.error('failed to read json file', {
      path: filePath,
      code: err && err.code,
      error: err && err.message ? err.message : String(err),
    });
    return { ok: false, exists: true, corrupt: false, transient: true, data: null, error: err };
  }
  try {
    return {
      ok: true,
      exists: true,
      corrupt: false,
      transient: false,
      data: JSON.parse(rawText),
      error: null,
    };
  } catch (err) {
    log.error('corrupt json file', {
      path: filePath,
      error: safeJsonParseErrorMessage(err),
    });
    backupCorruptFile(filePath);
    return { ok: false, exists: true, corrupt: true, transient: false, data: null, error: err };
  }
}

function syncPath(filePath, flags) {
  const fd = fs.openSync(filePath, flags);
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function writeAllSync(fd, text) {
  const buffer = Buffer.from(text, 'utf8');
  let offset = 0;
  while (offset < buffer.length) {
    offset += fs.writeSync(fd, buffer, offset, buffer.length - offset);
  }
}

/**
 * Atomically write JSON via a per-PID `.tmp` file with bounded Windows
 * `EPERM`/`EBUSY`/`EACCES` rename retries and cleanup on failure.
 * @param {string} filePath
 * @param {any} data
 * @param {{ mode?: number, durable?: boolean }} [options]
 */
function writeJsonFileAtomic(filePath, data, { mode, durable = false } = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  let wroteTmp = false;
  /** @type {number | undefined} */
  let fd;
  try {
    const payload = `${JSON.stringify(data)}\n`;
    fd = mode != null ? fs.openSync(tmp, 'w', mode) : fs.openSync(tmp, 'w');
    wroteTmp = true;
    writeAllSync(fd, payload);
    if (mode != null && process.platform !== 'win32') {
      fs.fchmodSync(fd, mode);
    }
    if (durable) fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    renameWithRetry(tmp, filePath);
    wroteTmp = false;
    // Persist the directory entry as well. Node cannot open directories on Windows.
    if (durable && process.platform !== 'win32') syncPath(path.dirname(filePath), 'r');
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
    if (wroteTmp) {
      try {
        fs.unlinkSync(tmp);
      } catch {}
    }
    throw err;
  }
}

/**
 * Shared transient-read guard and recovery helper for JSON state stores.
 *
 * When a startup or reload read fails with a transient I/O error (`EBUSY`,
 * `EACCES`, `EPERM`, etc.), the store stays marked degraded (`isDegraded()`),
 * refuses to overwrite disk until a subsequent read succeeds, and runs
 * `mergeRecovered(diskState)` as soon as the file becomes readable again.
 *
 * @template T
 * @param {{
 *   filePath: string | null | undefined,
 *   label: string,
 *   parse: (raw: any) => T,
 *   empty: () => T,
 *   mergeRecovered: (diskState: T) => void,
 *   writeOptions?: { mode?: number },
 * }} options
 */
function createRecoverableJsonStore({
  filePath,
  label,
  parse,
  empty,
  mergeRecovered,
  writeOptions,
}) {
  const pathName = filePath || null;
  let diskReadFailed = false;

  /** @returns {{ state: T, transientError: boolean, exists: boolean }} */
  function read() {
    if (!pathName) {
      return { state: empty(), transientError: false, exists: false };
    }
    const res = readJsonFile(pathName);
    if (!res.ok) {
      return {
        state: empty(),
        transientError: Boolean(res.transient),
        exists: Boolean(res.exists),
      };
    }
    return {
      state: res.exists ? parse(res.data) : empty(),
      transientError: false,
      exists: Boolean(res.exists),
    };
  }

  /** @returns {{ state: T, transientError: boolean, exists: boolean }} */
  function load() {
    const loaded = read();
    diskReadFailed = loaded.transientError;
    return loaded;
  }

  /** @returns {boolean} True when disk state is known (never failed or just recovered). */
  function recover() {
    if (!pathName || !diskReadFailed) return true;
    const check = read();
    if (check.transientError) return false;
    mergeRecovered(check.state);
    diskReadFailed = false;
    return true;
  }

  /**
   * Persist state atomically after ensuring any prior transient read failure
   * has recovered and merged disk state. Pass a `serialize` callback so the
   * serialized payload always reflects the post-recovery merged state.
   *
   * @param {(() => any) | any} serialize
   * @param {{ forceOverwrite?: boolean }} [options]
   */
  function write(serialize, { forceOverwrite = false } = {}) {
    if (!pathName) return;
    if (diskReadFailed && !forceOverwrite && !recover()) {
      throw new Error(`refusing to overwrite ${label} after transient read failure`);
    }
    const payload = typeof serialize === 'function' ? serialize() : serialize;
    writeJsonFileAtomic(pathName, payload, writeOptions);
    if (forceOverwrite) diskReadFailed = false;
  }

  return {
    path: pathName,
    read,
    load,
    recover,
    write,
    isDegraded() {
      return diskReadFailed;
    },
  };
}

module.exports = {
  readJsonFile,
  writeJsonFileAtomic,
  createRecoverableJsonStore,
};
