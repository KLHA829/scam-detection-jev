#!/usr/bin/env node
// @ts-check
'use strict';

/**
 * Cross-platform `npm test` launcher (JS test runner + Python unittest runner).
 * Replaces inline POSIX `LLM_REVIEW_COOLDOWN_MS=0 ...` so Windows PowerShell/cmd
 * and Linux/macOS run the exact same command.
 */

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const UNSET_ENV = [
  'BLOCK_ENABLED',
  'HEURISTIC_ENABLED',
  'OPERATOR_MODE',
  'CAREGIVER_ALERT_WEBHOOK_URL',
  'HEARTBEAT_PING_URL',
  'HEARTBEAT_INTERVAL_MS',
  'CONTEXT_LLM_ENABLED',
  'INBOUND_MAX_CONCURRENCY',
  'LLM_REVIEW_ENABLED',
  'LLM_REVIEW_MAX_RETRIES',
  'LLM_REVIEW_DAILY_MAX_CALLS',
  'ACTION_PACER_DAILY_MAX',
  'WA_ACTION_PACER_JITTER_MS',
  'PITCH_LABEL_ENABLED',
  'MALICIOUS_HOSTS_PATH',
  'BOT_STATE_DB_PATH',
  'OPERATOR_MODE_PATH',
  'REVIEW_QUEUE_PATH',
  'LLM_REVIEW_COOLDOWN_PATH',
  'BLOCK_LOG_PATH',
  'BOT_CONTACT_NAMES_PATH',
  'USER_RESTORED_CHATS_PATH',
  'RECENT_CONTEXT_PATH',
  'RECENT_CONTEXT_TTL_MS',
  'BLOCK_LOG_RETENTION_DAYS',
  'WA_TRANSPORT',
  'WA_BRIDGE_URL',
  'WA_BRIDGE_TOKEN',
  'WA_BRIDGE_AUTO_START',
  'WA_BRIDGE_BIN',
  'WA_BRIDGE_TIMEOUT_MS',
  'WA_BRIDGE_SSE_IDLE_MS',
  'WA_BRIDGE_CRASH_BACKOFF_MAX_MS',
  'WA_BRIDGE_DB_PATH',
  'WA_BRIDGE_CURSOR_PATH',
  // Prevent a parent `node --test` context leaking into the child runner.
  'NODE_TEST_CONTEXT',
];

const TARGETING_FLAGS = new Set([
  '--test-name-pattern',
  '--test-skip-pattern',
  '--test-only',
  '--test-shard',
  '--test-rerun-failures',
  '--experimental-test-tag-filter',
  '--watch',
]);

const VALUE_FLAGS = new Set([
  '-C',
  '-e',
  '-r',
  '--allow-fs-read',
  '--allow-fs-write',
  '--build-snapshot-config',
  '--conditions',
  '--cpu-prof-dir',
  '--cpu-prof-interval',
  '--cpu-prof-name',
  '--debug-port',
  '--diagnostic-dir',
  '--disable-proto',
  '--disable-warning',
  '--dns-result-order',
  '--env-file',
  '--env-file-if-exists',
  '--eval',
  '--experimental-config-file',
  '--experimental-loader',
  '--experimental-package-map',
  '--experimental-sea-config',
  '--experimental-test-isolation',
  '--heap-prof-dir',
  '--heap-prof-interval',
  '--heap-prof-name',
  '--heapsnapshot-near-heap-limit',
  '--heapsnapshot-signal',
  '--icu-data-dir',
  '--import',
  '--input-type',
  '--inspect-port',
  '--inspect-publish-uid',
  '--loader',
  '--localstorage-file',
  '--max-http-header-size',
  '--max-old-space-size-percentage',
  '--network-family-autoselection-attempt-timeout',
  '--openssl-config',
  '--redirect-warnings',
  '--report-dir',
  '--report-directory',
  '--report-filename',
  '--report-signal',
  '--require',
  '--run',
  '--secure-heap',
  '--secure-heap-min',
  '--snapshot-blob',
  '--test-concurrency',
  '--test-coverage-branches',
  '--test-coverage-exclude',
  '--test-coverage-functions',
  '--test-coverage-include',
  '--test-coverage-lines',
  '--test-global-setup',
  '--test-isolation',
  '--test-random-seed',
  '--test-reporter',
  '--test-reporter-destination',
  '--test-timeout',
  '--title',
  '--tls-cipher-list',
  '--tls-keylog',
  '--trace-event-categories',
  '--trace-event-file-pattern',
  '--trace-require-module',
  '--unhandled-rejections',
  '--use-largepages',
  '--v8-pool-size',
  '--watch-kill-signal',
  '--watch-path',
]);

const ENV_FILE_FLAGS = new Set(['--env-file', '--env-file-if-exists']);

/**
 * Node's `--env-file` would reload variables that UNSET_ENV just cleared,
 * bypassing test isolation, so these flags are dropped from the forwarded args.
 * Everything after a `--` terminator is positional and left untouched.
 * @param {string[]} cliArgs
 * @returns {{ args: string[], stripped: boolean }}
 */
function stripEnvFileArgs(cliArgs) {
  const args = [];
  let stripped = false;
  for (let i = 0; i < cliArgs.length; i += 1) {
    const arg = cliArgs[i];
    if (arg === '--') {
      args.push(arg, ...cliArgs.slice(i + 1));
      break;
    }
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    if (ENV_FILE_FLAGS.has(flag)) {
      stripped = true;
      if (eq === -1) i += 1;
      continue;
    }
    args.push(arg);
  }
  return { args, stripped };
}

// Subset of TARGETING_FLAGS that consume a separate value token.
const VALUE_TAKING_TARGETING = new Set([
  '--test-name-pattern',
  '--test-skip-pattern',
  '--test-shard',
  '--test-rerun-failures',
  '--experimental-test-tag-filter',
]);

/**
 * Positional (non-flag) arguments that select JS test files, skipping only
 * options that take a separate value argument.
 * @param {string[]} cliArgs
 * @returns {string[]}
 */
function positionalArgs(cliArgs) {
  const out = [];
  for (let i = 0; i < cliArgs.length; i += 1) {
    const arg = cliArgs[i];
    if (arg === '--') {
      out.push(...cliArgs.slice(i + 1));
      break;
    }
    if (!arg.startsWith('-')) {
      out.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    if (eq === -1 && (VALUE_FLAGS.has(flag) || VALUE_TAKING_TARGETING.has(flag)) && i + 1 < cliArgs.length) {
      i += 1;
    }
  }
  return out;
}

/**
 * Expand brace alternatives containing top-level commas (`{a,b}`), matching
 * Node's test-runner glob expansion while leaving single-item `{a}` literal.
 * @param {string} pattern
 * @param {number} [limit]
 * @returns {string[]}
 */
function expandBraces(pattern, limit = 256) {
  for (let i = 0; i < pattern.length; i += 1) {
    if (pattern[i] !== '{') continue;
    let depth = 1;
    const parts = [];
    let partStart = i + 1;
    let j = i + 1;
    for (; j < pattern.length && depth > 0; j += 1) {
      if (pattern[j] === '{') depth += 1;
      else if (pattern[j] === '}') {
        depth -= 1;
        if (depth === 0) parts.push(pattern.slice(partStart, j));
      } else if (pattern[j] === ',' && depth === 1) {
        parts.push(pattern.slice(partStart, j));
        partStart = j + 1;
      }
    }
    if (depth !== 0 || parts.length < 2) continue;
    const prefix = pattern.slice(0, i);
    const suffix = pattern.slice(j);
    const out = [];
    for (const part of parts) {
      for (const expanded of expandBraces(`${prefix}${part}${suffix}`, limit - out.length)) {
        out.push(expanded);
        if (out.length >= limit) return out;
      }
    }
    return out;
  }
  return [pattern];
}

/**
 * Compile one path segment (no `/`) of a glob pattern into a RegExp.
 * Translates `[!...]` negated glob classes to `[^...]`.
 * @param {string} seg
 * @returns {RegExp}
 */
function segmentToRegExp(seg) {
  let re = '';
  for (let i = 0; i < seg.length; i += 1) {
    const c = seg[i];
    if (c === '*') {
      while (seg[i + 1] === '*') i += 1;
      re += '.*';
    } else if (c === '?') {
      re += '.';
    } else if (c === '[') {
      const close = seg.indexOf(']', i + 1);
      if (close === -1) {
        re += '\\[';
      } else {
        const body = seg.slice(i + 1, close);
        if (body === '!') {
          re += '\\[!\\]';
        } else {
          re += `[${body.startsWith('!') ? `^${body.slice(1)}` : body}]`;
        }
        i = close;
      }
    } else {
      re += c.replace(/[.+^${}()|\\]/g, '\\$&');
    }
  }
  try {
    return new RegExp(`^${re}$`);
  } catch {
    // Uncompilable classes (e.g. descending ranges like [z-a]) never match,
    // so the selector loop can move on to the next argument.
    return /$^/;
  }
}

/**
 * Whether a single brace-free normalized pattern matches at least one path.
 * Splits at the first magic segment so `./`, `../`, and absolute prefixes form
 * `baseDir` and shallow globs never walk deeper than the pattern allows.
 * @param {string} pattern
 * @returns {boolean}
 */
function globExists(pattern) {
  if (!/[*?[]/.test(pattern)) return fs.existsSync(pattern);
  const matchDirOnly = pattern !== '/' && (pattern.endsWith('/') || pattern.endsWith('/.'));
  let trimmed = pattern.replace(/\/+$/, '');
  if (matchDirOnly && trimmed.endsWith('/.')) trimmed = trimmed.slice(0, -2);
  const allSegments = trimmed.split('/');
  const firstMagic = allSegments.findIndex((seg) => /[*?[]/.test(seg));
  let baseDir;
  if (firstMagic === 0) {
    baseDir = '.';
  } else if (firstMagic === 1 && allSegments[0] === '') {
    baseDir = '/';
  } else if (firstMagic === 1 && /^[A-Za-z]:$/.test(allSegments[0])) {
    baseDir = `${allSegments[0]}/`;
  } else {
    baseDir = allSegments.slice(0, firstMagic).join('/');
  }

  /** @type {(string | RegExp)[]} */
  const compiled = [];
  for (const seg of allSegments.slice(firstMagic)) {
    if (seg === '' || seg === '.') continue;
    if (seg === '**' && compiled[compiled.length - 1] === '**') continue;
    compiled.push(seg === '**' ? '**' : segmentToRegExp(seg));
  }
  if (compiled.length === 0) return fs.existsSync(baseDir);

  const visited = new Set();

  /**
   * @param {string} dir
   * @param {fs.Dirent[]} entries
   * @param {number} segIdx
   * @returns {boolean}
   */
  function matchInEntries(dir, entries, segIdx) {
    const re = compiled[segIdx];
    if (typeof re === 'string') return false;
    const isLast = segIdx === compiled.length - 1;
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      if (!re.test(entry.name)) continue;
      if (isLast) {
        if (!matchDirOnly || entry.isDirectory()) return true;
      } else if (entry.isDirectory()) {
        if (matchSegments(path.join(dir, entry.name), segIdx + 1)) return true;
      }
    }
    return false;
  }

  /**
   * @param {string} dir
   * @param {number} segIdx
   * @returns {boolean}
   */
  function matchSegments(dir, segIdx) {
    const key = `${dir}\0${segIdx}`;
    if (visited.has(key)) return false;
    visited.add(key);

    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return false;
    }

    const current = compiled[segIdx];
    const isLast = segIdx === compiled.length - 1;
    if (current === '**') {
      if (!isLast && matchInEntries(dir, entries, segIdx + 1)) return true;
      if (isLast) {
        return entries.some((entry) => {
          if (entry.name === 'node_modules' || entry.name === '.git') return false;
          return !matchDirOnly || entry.isDirectory();
        });
      }
      for (const entry of entries) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue;
        if (entry.isDirectory() && matchSegments(path.join(dir, entry.name), segIdx)) return true;
      }
      return false;
    }

    return matchInEntries(dir, entries, segIdx);
  }

  return matchSegments(baseDir, 0);
}

/**
 * Whether a positional test selector matches at least one path on disk.
 * @param {string} arg
 * @returns {boolean}
 */
function targetExists(arg) {
  const pattern = arg.replace(/\\/g, '/');
  // Node >= 22 ships the same glob engine `node --test` uses, so prefer it
  // over the hand-rolled matcher to avoid semantic drift. @types/node may
  // lag the runtime API, hence the any-cast.
  const nodeGlobSync = /** @type {any} */ (fs).globSync;
  if (typeof nodeGlobSync === 'function') {
    try {
      return nodeGlobSync(pattern, {
        exclude: (name) => name === 'node_modules' || name === '.git',
      }).length > 0;
    } catch {
      return true;
    }
  }
  // Syntax the matcher does not model — extglobs (@(...), !(...)) and brace
  // ranges ({a..c}) — defers to Node rather than risk a false rejection.
  if (/[?*+@!]\(/.test(pattern) || /\{[^{}]*\.\.[^{}]*\}/.test(pattern)) return true;
  return expandBraces(pattern).some(globExists);
}

/**
 * Return true when CLI arguments narrow which JS tests execute (positional
 * file/glob/dir arguments or test-filtering flags), as opposed to runner/reporter
 * flags like `--test-reporter=tap` that still run the full JS suite.
 * @param {string[]} cliArgs
 * @returns {boolean}
 */
function isTargetedJsRun(cliArgs) {
  for (let i = 0; i < cliArgs.length; i += 1) {
    const arg = cliArgs[i];
    if (arg === '--') {
      return i + 1 < cliArgs.length;
    }
    if (!arg.startsWith('-')) {
      return true;
    }
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    if (TARGETING_FLAGS.has(flag)) {
      return true;
    }
    if (eq === -1 && VALUE_FLAGS.has(flag) && i + 1 < cliArgs.length) {
      i += 1;
    }
  }
  return false;
}

/**
 * Resolve optional `--test-concurrency=<N>` from `TEST_CONCURRENCY` when the
 * caller has not already passed `--test-concurrency` on the CLI.
 * Rejects non-positive / non-integer values instead of silently ignoring them.
 * @param {string[]} cliArgs
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string[]}
 */
function resolveTestConcurrencyArgs(cliArgs, env = process.env) {
  for (const arg of cliArgs) {
    if (arg === '--') break;
    if (arg === '--test-concurrency' || arg.startsWith('--test-concurrency=')) {
      return [];
    }
  }
  const raw = env && typeof env.TEST_CONCURRENCY === 'string' ? env.TEST_CONCURRENCY.trim() : '';
  if (!raw) return [];
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new Error(`TEST_CONCURRENCY must be a positive integer, got ${JSON.stringify(raw)}`);
  }
  return [`--test-concurrency=${raw}`];
}

/**
 * Spawn a child process asynchronously and resolve when it exits or errors.
 * @param {string} command
 * @param {string[]} args
 * @param {{ env: NodeJS.ProcessEnv, captureOutput: boolean }} opts
 * @returns {{ child: import('child_process').ChildProcess, done: Promise<{ status: number | null, error: Error | null, stdout: string, stderr: string }>, isDone: () => boolean }}
 */
function startChild(command, args, opts) {
  const child = spawn(command, args, {
    stdio: opts.captureOutput ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    env: opts.env,
  });
  let stdout = '';
  let stderr = '';
  let finished = false;
  if (opts.captureOutput) {
    child.stdout?.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk;
    });
  }
  const done = new Promise((resolve) => {
    child.once('error', (error) => {
      finished = true;
      resolve({ status: null, error, stdout, stderr });
    });
    child.once('close', (status) => {
      finished = true;
      resolve({ status, error: null, stdout, stderr });
    });
  });
  return { child, done, isDone: () => finished };
}

async function main() {
  const env = { ...process.env, LLM_REVIEW_COOLDOWN_MS: '0' };
  for (const key of UNSET_ENV) delete env[key];

  const { args: cliArgs, stripped: envFileStripped } = stripEnvFileArgs(process.argv.slice(2));
  if (envFileStripped) {
    console.error('[INFO] ignoring --env-file/--env-file-if-exists: test env isolation clears those variables');
  }

  let concurrencyArgs;
  try {
    concurrencyArgs = resolveTestConcurrencyArgs(cliArgs, env);
  } catch (err) {
    console.error(`[ERROR] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  const jsArgs = ['--require', './scripts/block-log-test-setup.js', '--test', ...concurrencyArgs, ...cliArgs];
  if (isTargetedJsRun(cliArgs)) {
    const jsRun = spawnSync(process.execPath, jsArgs, { stdio: 'inherit', env });
    if (jsRun.error) {
      console.error(`[ERROR] failed to run JS tests: ${jsRun.error.message}`);
      process.exit(1);
    }
    if (jsRun.status !== 0) {
      process.exit(jsRun.status === null ? 1 : jsRun.status);
    }
    const targets = positionalArgs(cliArgs);
    if (targets.length > 0 && !targets.some(targetExists)) {
      console.error(`[ERROR] targeted test selector matched no files: ${targets.join(', ')}`);
      process.exit(1);
    }
    process.exit(0);
  }

  // Full suite: run JS and Python suites concurrently. Stream JS directly and
  // buffer Python output so reporter streams (e.g. dot/tap) never interleave.
  const jsProc = startChild(process.execPath, jsArgs, { env, captureOutput: false });
  const pyProc = startChild(process.execPath, ['scripts/run-py-tests.js'], { env, captureOutput: true });

  const jsResult = await jsProc.done;
  if (jsResult.error || jsResult.status !== 0) {
    if (!pyProc.isDone()) {
      pyProc.child.kill();
      await pyProc.done;
    }
    if (jsResult.error) {
      console.error(`[ERROR] failed to run JS tests: ${jsResult.error.message}`);
      process.exitCode = 1;
      return;
    }
    process.exitCode = jsResult.status === null ? 1 : jsResult.status;
    return;
  }

  const pyResult = await pyProc.done;
  if (pyResult.stdout) process.stdout.write(pyResult.stdout);
  if (pyResult.stderr) process.stderr.write(pyResult.stderr);
  if (pyResult.error) {
    console.error(`[ERROR] failed to run Python tests: ${pyResult.error.message}`);
    process.exitCode = 1;
    return;
  }

  // Use exitCode rather than process.exit() so buffered Python output flushes
  // completely when stdout/stderr is piped.
  process.exitCode = pyResult.status === null ? 1 : pyResult.status;
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`[ERROR] test runner failed: ${err && err.message ? err.message : err}`);
    process.exitCode = 1;
  });
}

module.exports = {
  isTargetedJsRun,
  stripEnvFileArgs,
  positionalArgs,
  targetExists,
  resolveTestConcurrencyArgs,
  startChild,
};
