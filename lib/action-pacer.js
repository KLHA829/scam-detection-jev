// @ts-check
'use strict';

const DEFAULT_GAP_MS = 3000;
const DEFAULT_JITTER_MS = 0;
const DEFAULT_DAILY_MAX = 0;

function envInt(env, key, fallback) {
  if (!env || env[key] == null || env[key] === '') return fallback;
  const n = Number(env[key]);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return n;
}

function strictEnvInt(env, key, fallback) {
  if (!env || env[key] == null || env[key] === '') return fallback;
  const raw = env[key];
  const trimmed = String(raw).trim();
  const n = /^[0-9]+$/.test(trimmed) ? Number(trimmed) : NaN;
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new RangeError(
      `[ERROR] ${key} must be a non-negative integer (got ${JSON.stringify(String(raw))}).`,
    );
  }
  return n;
}

function dayKey(nowMs) {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function createActionPacer({
  env = process.env,
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  random = Math.random,
} = {}) {
  const gapMs = envInt(env, 'WA_ACTION_GAP_MS', DEFAULT_GAP_MS);
  const jitterMs = strictEnvInt(env, 'WA_ACTION_PACER_JITTER_MS', DEFAULT_JITTER_MS);
  const dailyMax = strictEnvInt(env, 'ACTION_PACER_DAILY_MAX', DEFAULT_DAILY_MAX);
  let lastAt = 0;
  let chain = Promise.resolve();
  let pauseChain = Promise.resolve();
  let budgetDay = '';
  let dayCount = 0;

  function consumeBudget() {
    if (dailyMax <= 0) return;
    const today = dayKey(now());
    if (budgetDay !== today) {
      budgetDay = today;
      dayCount = 0;
    }
    if (dayCount >= dailyMax) {
      const err = new Error(
        `action pacer daily write cap reached (ACTION_PACER_DAILY_MAX=${dailyMax})`,
      );
      /** @type {any} */ (err).code = 'ACTION_PACER_DAILY_MAX';
      throw err;
    }
    dayCount += 1;
  }

  async function runPause() {
    consumeBudget();
    if (gapMs <= 0) return;
    const t = now();
    if (lastAt !== 0) {
      const wait = lastAt + gapMs - t;
      if (wait > 0) {
        const jitter = jitterMs > 0
          ? Math.floor(Math.min(1, Math.max(0, Number(random()) || 0)) * jitterMs)
          : 0;
        await sleep(wait + jitter);
      }
    }
    lastAt = now();
  }

  function pause() {
    const run = pauseChain.then(runPause, runPause);
    pauseChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  function exclusive(fn) {
    const run = chain.then(fn, fn);
    chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  return {
    pause,
    exclusive,
    gapMs,
    jitterMs,
    dailyMax,
  };
}

module.exports = {
  DEFAULT_GAP_MS,
  DEFAULT_JITTER_MS,
  DEFAULT_DAILY_MAX,
  createActionPacer,
};
