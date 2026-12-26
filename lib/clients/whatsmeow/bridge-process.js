'use strict';

const crypto = require('crypto');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const log = require('../../core/log');

const DEFAULT_BRIDGE_URL = 'http://127.0.0.1:8767';
const DEFAULT_BRIDGE_CRASH_BACKOFF_MAX_MS = 60000;
const DEFAULT_BRIDGE_HEALTHY_UPTIME_MS = 60000;

function isLoopbackHostname(hostname) {
  const clean = String(hostname || '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  if (!clean) return false;
  if (clean === 'localhost' || clean === '::1') return true;
  return net.isIPv4(clean) && clean.startsWith('127.');
}

function validateBridgeBaseUrl(rawUrl, { requireHttp = false } = {}) {
  const input = String(rawUrl || DEFAULT_BRIDGE_URL).trim();
  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    throw new Error(`Invalid WA_BRIDGE_URL: ${input}`);
  }
  if (requireHttp && parsed.protocol !== 'http:') {
    throw new Error(`Auto-started wa-bridge only supports http:// URLs: ${input}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`WA_BRIDGE_URL must use http or https: ${input}`);
  }
  if (!isLoopbackHostname(parsed.hostname)) {
    throw new Error(`WA_BRIDGE_URL must point to loopback (127.0.0.1, localhost, or ::1): ${input}`);
  }
  return parsed.origin;
}

/**
 * Exponential crash-loop backoff for the auto-started Go bridge. The counter resets
 * only when the previous run stayed healthy/connected for at least `resetMs`.
 * @param {{ baseMs: number, maxMs: number, resetMs: number }} options
 */
function createBridgeCrashBackoff({ baseMs, maxMs, resetMs }) {
  const base = Math.max(1, Math.min(baseMs, maxMs));
  const max = Math.max(base, maxMs);
  let delayMs = base;
  let crashes = 0;
  return {
    next(healthyUptimeMs = 0) {
      if (healthyUptimeMs >= resetMs) {
        delayMs = base;
        crashes = 0;
      }
      const wait = delayMs;
      delayMs = Math.min(wait * 2, max);
      crashes += 1;
      return wait;
    },
    get crashes() {
      return crashes;
    },
    get maxMs() {
      return max;
    },
  };
}

function allocateLoopbackPort(host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, host, () => {
      const addr = srv.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      srv.close((err) => {
        if (err) reject(err);
        else if (!port) reject(new Error('failed to allocate loopback port'));
        else resolve(port);
      });
    });
  });
}

function defaultBridgeBinaryPath() {
  const exe = process.platform === 'win32' ? 'wa-bridge.exe' : 'wa-bridge';
  return path.join(__dirname, '..', '..', '..', 'wa-bridge', exe);
}

const BIND_CONFLICT_RE = /bind:|address already in use|only one usage of each socket address/i;

// The Go sidecar only needs OS/runtime basics and its own feature flags. Keep
// provider and mask-worker secrets (OPENAI_API_KEY, LLM_REVIEW_API_KEY,
// JEVLIKE_API_KEY, ...) out of the spawned child environment.
const BRIDGE_CHILD_ENV_EXACT = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'LC_MESSAGES',
  'TZ',
  'TMPDIR',
  'TMP',
  'TEMP',
  'SystemRoot',
  'SystemDrive',
  'ComSpec',
  'PATHEXT',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'OS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'ALL_PROXY',
  'GOMEMLIMIT',
].map((key) => key.toUpperCase()));
const BRIDGE_CHILD_ENV_PREFIXES = ['WA_BRIDGE_'];

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @param {Record<string, string | undefined>} [overrides]
 * @returns {NodeJS.ProcessEnv}
 */
function bridgeChildEnv(env = process.env, overrides = {}) {
  /** @type {NodeJS.ProcessEnv} */
  const out = {};
  if (env && typeof env === 'object') {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) continue;
      const upper = key.toUpperCase();
      if (
        BRIDGE_CHILD_ENV_EXACT.has(upper) ||
        BRIDGE_CHILD_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))
      ) {
        out[key] = value;
      }
    }
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function hasNonEmptyEnv(value) {
  return value != null && String(value).trim() !== '';
}

function resolveAutoStart(options, env) {
  if (options.autoStart !== undefined) {
    return Boolean(options.autoStart);
  }
  const raw = env && env.WA_BRIDGE_AUTO_START != null
    ? String(env.WA_BRIDGE_AUTO_START).trim().toLowerCase()
    : '';
  if (raw === '1' || raw === 'true') return true;
  if (raw === '0' || raw === 'false') return false;
  const externalConfigured =
    hasNonEmptyEnv(options.baseUrl) ||
    hasNonEmptyEnv(env && env.WA_BRIDGE_URL) ||
    hasNonEmptyEnv(options.token) ||
    hasNonEmptyEnv(env && env.WA_BRIDGE_TOKEN);
  return !externalConfigured;
}

function effectiveDbPath(input = {}) {
  const hasOptionShape = Boolean(input && typeof input === 'object' && ('env' in input || 'dbPath' in input));
  const env = hasOptionShape ? (input.env || process.env) : input;
  const dbPath = hasOptionShape ? input.dbPath : undefined;
  return (
    dbPath ||
    (hasNonEmptyEnv(env && env.WA_BRIDGE_DB_PATH)
      ? String(env && env.WA_BRIDGE_DB_PATH).trim()
      : path.join(process.cwd(), 'wa-bridge.db'))
  );
}

function createBridgeProcess(ctx) {
  function detachExitCleanups() {
    if (ctx.exitCleanup) {
      process.removeListener('exit', ctx.exitCleanup);
      ctx.exitCleanup = null;
    }
    if (ctx.sigtermCleanup) {
      process.removeListener('SIGTERM', ctx.sigtermCleanup);
      ctx.sigtermCleanup = null;
    }
    if (ctx.sigintCleanup) {
      process.removeListener('SIGINT', ctx.sigintCleanup);
      ctx.sigintCleanup = null;
    }
  }

  async function stopSpawnedBridge() {
    detachExitCleanups();
    if (ctx.stopPromise) return ctx.stopPromise;
    if (ctx.bridgeChild) {
      const child = ctx.bridgeChild;
      ctx.bridgeChild = null;
      if (child.pid != null && child.exitCode == null && child.signalCode == null) {
        ctx.stopPromise = /** @type {Promise<void>} */ (new Promise((resolve) => {
          const timer = setTimeout(() => {
            try {
              child.kill('SIGKILL');
            } catch { /* best-effort kill after SIGTERM timeout */ }
            resolve();
          }, 3000);
          child.once('exit', () => {
            clearTimeout(timer);
            resolve();
          });
          try {
            child.stdin?.end();
          } catch { /* best-effort stdin close */ }
          try {
            child.kill('SIGTERM');
          } catch { /* best-effort termination */ }
        })).finally(() => {
          ctx.stopPromise = null;
        });
        await ctx.stopPromise;
      }
    }
  }

  async function waitForChildBindConflict(waitMs) {
    if (!ctx.lastSpawnMeta || ctx.configuredUrl || ctx.destroyed) return false;
    const meta = ctx.lastSpawnMeta;
    const raceTimeout = (promise, ms) => {
      let timer;
      return Promise.race([
        promise,
        new Promise((resolve) => {
          timer = setTimeout(resolve, ms);
        }),
      ]).finally(() => clearTimeout(timer));
    };
    await raceTimeout(meta.exited, waitMs);
    await raceTimeout(Promise.all([meta.stderrClosed, meta.stdoutClosed]), 50);
    return meta.isBindConflict();
  }

  async function spawnBridgeAttempt() {
    await stopSpawnedBridge();
    ctx.bridgeChildDead = false;
    ctx.bridgeHealthyAt = null;
    ctx.pendingCrashHealthyUptime = 0;
    if (ctx.autoRotateToken || !ctx.token) {
      ctx.token = crypto.randomBytes(32).toString('hex');
    }

    let bindHost = '127.0.0.1';
    let port;
    if (ctx.configuredUrl) {
      const parsed = new URL(ctx.configuredUrl);
      bindHost = parsed.hostname.replace(/^\[|\]$/g, '');
      port = parsed.port || '80';
      ctx.baseUrl = ctx.configuredUrl;
    } else {
      port = String(await allocateLoopbackPort(bindHost));
      ctx.baseUrl = `http://${bindHost}:${port}`;
    }

    const child = spawn(ctx.binPath, ctx.binArgs, {
      env: bridgeChildEnv(ctx.env, {
        WA_BRIDGE_HOST: bindHost,
        WA_BRIDGE_PORT: port,
        WA_BRIDGE_TOKEN: ctx.token,
        WA_BRIDGE_DB_PATH: ctx.dbPath,
        WA_BRIDGE_WATCH_STDIN: '1',
      }),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.stdin?.on('error', () => {});
    let stdoutRemainder = '';
    const stdoutClosed = child.stdout
      ? new Promise((resolve) => {
          const logStdoutLine = (rawLine) => {
            const line = rawLine.trim();
            if (line) log.warn('wa-bridge stdout', { message: line });
          };
          child.stdout.on('data', (chunk) => {
            stdoutRemainder += String(chunk);
            let newlineAt = stdoutRemainder.indexOf('\n');
            while (newlineAt !== -1) {
              logStdoutLine(stdoutRemainder.slice(0, newlineAt).replace(/\r$/, ''));
              stdoutRemainder = stdoutRemainder.slice(newlineAt + 1);
              newlineAt = stdoutRemainder.indexOf('\n');
            }
            if (stdoutRemainder.length > 4096) {
              logStdoutLine(stdoutRemainder.slice(0, 4096));
              stdoutRemainder = stdoutRemainder.slice(4096);
            }
          });
          child.stdout.on('end', () => {
            if (stdoutRemainder) {
              logStdoutLine(stdoutRemainder);
              stdoutRemainder = '';
            }
          });
          child.stdout.once('close', resolve);
        })
      : Promise.resolve();
    let stderrTail = '';
    const stderrClosed = child.stderr
      ? new Promise((resolve) => {
          child.stderr.on('data', (chunk) => {
            const text = String(chunk);
            stderrTail = (stderrTail + text).slice(-4096);
            const line = text.trim();
            if (line) log.warn('wa-bridge stderr', { message: line });
          });
          child.stderr.once('close', resolve);
        })
      : Promise.resolve();
    ctx.bridgeChild = child;

    ctx.exitCleanup = () => {
      try {
        child.kill();
      } catch { /* best-effort stop */ }
    };
    const makeSignalCleanup = (signal) => () => {
      detachExitCleanups();
      if (process.listenerCount(signal) === 0) {
        ctx.destroyed = true;
        if (ctx.reconnectTimer) {
          clearTimeout(ctx.reconnectTimer);
          ctx.reconnectTimer = null;
        }
        if (ctx.sseAbort) {
          ctx.sseAbort.abort();
          ctx.sseAbort = null;
        }
        ctx.signalShutdownPromise = stopSpawnedBridge().finally(() => {
          process.exit(128 + (signal === 'SIGINT' ? 2 : 15));
        });
      } else {
        try {
          child.kill('SIGTERM');
        } catch { /* best-effort termination */ }
      }
    };
    ctx.sigtermCleanup = makeSignalCleanup('SIGTERM');
    ctx.sigintCleanup = makeSignalCleanup('SIGINT');
    process.once('exit', ctx.exitCleanup);
    process.once('SIGTERM', ctx.sigtermCleanup);
    process.once('SIGINT', ctx.sigintCleanup);

    /** @type {Error|null} */
    let exitError = null;
    let startupComplete = false;
    let resolveExited;
    const exited = new Promise((resolve) => {
      resolveExited = resolve;
    });
    const isBindConflict = () =>
      !ctx.configuredUrl && !ctx.destroyed && BIND_CONFLICT_RE.test(stderrTail);
    ctx.lastSpawnMeta = { exited, stderrClosed, stdoutClosed, isBindConflict };

    child.once('error', (err) => {
      const code = /** @type {NodeJS.ErrnoException} */ (err).code;
      exitError =
        code === 'ENOENT'
          ? new Error(
              `wa-bridge binary not found at ${ctx.binPath}. Run "npm run wa-bridge:build".`,
              { cause: err },
            )
          : err;
      ctx.bridgeChildDead = true;
      resolveExited();
      if (startupComplete && !ctx.destroyed) {
        ctx.captureCrashHealthyUptime();
        log.error('wa-bridge child errored; will restart', { error: err.message });
        if (ctx.sseAbort) ctx.sseAbort.abort();
        void ctx.transitionDisconnected('bridge_error');
      } else {
        ctx.resetReadiness();
      }
    });
    child.once('exit', (code, signal) => {
      const intentionalStop = ctx.bridgeChild !== child;
      if (ctx.bridgeChild === child) ctx.bridgeChild = null;
      ctx.bridgeChildDead = true;
      if (!ctx.destroyed && !exitError) {
        exitError = new Error(`wa-bridge exited early (code=${code}, signal=${signal})`);
      }
      resolveExited();
      if (startupComplete && !ctx.destroyed && !intentionalStop) {
        ctx.captureCrashHealthyUptime();
        log.error('wa-bridge child exited unexpectedly; will restart', { code, signal });
        if (ctx.sseAbort) ctx.sseAbort.abort();
        void ctx.transitionDisconnected('bridge_exited');
      } else {
        ctx.resetReadiness();
      }
    });

    const buildExitError = async (err) => {
      await Promise.race([
        Promise.all([stderrClosed, stdoutClosed]),
        new Promise((resolve) => setTimeout(resolve, 50)),
      ]);
      await stopSpawnedBridge();
      return Object.assign(err, { bindConflict: isBindConflict() });
    };

    const deadline = Date.now() + ctx.timeoutMs;
    while (Date.now() < deadline) {
      if (exitError) {
        throw await buildExitError(exitError);
      }
      try {
        await ctx.refreshHealth();
        if (exitError) {
          throw await buildExitError(exitError);
        }
        if (ctx.bridgeChildDead) {
          throw await buildExitError(new Error('wa-bridge exited during startup'));
        }
        startupComplete = true;
        return;
      } catch (err) {
        if (err && /** @type {any} */ (err).bindConflict !== undefined) {
          throw err;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    if (exitError) {
      throw await buildExitError(exitError);
    }
    await stopSpawnedBridge();
    throw new Error(`wa-bridge did not become healthy within ${ctx.timeoutMs}ms`);
  }

  async function spawnBridgeIfNeeded() {
    if (!ctx.autoStart) return;
    const maxAttempts = ctx.configuredUrl ? 1 : 3;
    let lastErr = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        await spawnBridgeAttempt();
        return;
      } catch (err) {
        lastErr = err;
        if (attempt < maxAttempts && err && /** @type {any} */ (err).bindConflict && !ctx.destroyed) {
          log.warn('wa-bridge ephemeral port bind conflict; retrying', {
            attempt,
            error: /** @type {any} */ (err).message,
          });
          continue;
        }
        throw err;
      }
    }
    throw lastErr;
  }

  return {
    detachExitCleanups,
    stopSpawnedBridge,
    waitForChildBindConflict,
    spawnBridgeAttempt,
    spawnBridgeIfNeeded,
  };
}

module.exports = {
  DEFAULT_BRIDGE_URL,
  DEFAULT_BRIDGE_CRASH_BACKOFF_MAX_MS,
  DEFAULT_BRIDGE_HEALTHY_UPTIME_MS,
  isLoopbackHostname,
  validateBridgeBaseUrl,
  createBridgeCrashBackoff,
  allocateLoopbackPort,
  defaultBridgeBinaryPath,
  bridgeChildEnv,
  hasNonEmptyEnv,
  resolveAutoStart,
  effectiveDbPath,
  createBridgeProcess,
};
