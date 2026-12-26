'use strict';

const DEFAULT_INBOUND_MAX_CONCURRENCY = 4;

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {number}
 */
function resolveInboundMaxConcurrency(env = process.env) {
  const raw = env && env.INBOUND_MAX_CONCURRENCY;
  if (raw == null || String(raw).trim() === '') return DEFAULT_INBOUND_MAX_CONCURRENCY;
  const trimmed = String(raw).trim();
  if (!/^[0-9]+$/.test(trimmed)) {
    throw new RangeError(
      `[ERROR] INBOUND_MAX_CONCURRENCY 必須係正整數（收到 ${JSON.stringify(String(raw))}）。\n` +
      `INBOUND_MAX_CONCURRENCY must be a positive integer (got ${JSON.stringify(String(raw))}).`,
    );
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(
      `[ERROR] INBOUND_MAX_CONCURRENCY 必須係正整數（收到 ${JSON.stringify(String(raw))}）。\n` +
      `INBOUND_MAX_CONCURRENCY must be a positive integer (got ${JSON.stringify(String(raw))}).`,
    );
  }
  return value;
}

/**
 * @typedef {Object} ConcurrencyLimiter
 * @property {number} limit
 * @property {number} active
 * @property {number} pending
 * @property {<T>(task: () => Promise<T>|T) => Promise<T>} run
 */

/**
 * FIFO awaited concurrency limiter.
 * @param {number} limit
 * @returns {ConcurrencyLimiter}
 */
function createConcurrencyLimiter(limit) {
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new RangeError('concurrency limit must be a positive integer');
  }
  let active = 0;
  /** @type {Array<() => void>} */
  const waiting = [];
  /** @returns {Promise<void>} */
  function acquire() {
    if (active < limit) {
      active += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      waiting.push(() => resolve(undefined));
    });
  }
  function release() {
    const next = waiting.shift();
    if (next) next();
    else active -= 1;
  }
  return {
    limit,
    get active() {
      return active;
    },
    get pending() {
      return waiting.length;
    },
    async run(task) {
      await acquire();
      try {
        return await task();
      } finally {
        release();
      }
    },
  };
}

module.exports = {
  DEFAULT_INBOUND_MAX_CONCURRENCY,
  resolveInboundMaxConcurrency,
  createConcurrencyLimiter,
};
