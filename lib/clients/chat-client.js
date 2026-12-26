'use strict';

const { envFlag } = require('../core/env-flag');

/**
 * @typedef {Object} LlmReviewOptions
 * @property {boolean} [enabled]
 * @property {string} [apiUrl]
 * @property {string} [apiKey]
 * @property {string} [model]
 * @property {number} [timeoutMs]
 * @property {number} [minConfidence]
 * @property {number} [maxTokens]
 * @property {number} [maxRetries]
 * @property {number} [dailyMaxCalls]
 * @property {number} [retryBaseMs]
 * @property {number} [retryMaxMs]
 * @property {() => number} [now]
 * @property {(ms: number) => Promise<void>} [sleep]
 * @property {() => number} [random]
 * @property {{ day: string, count: number }} [budgetState]
 * @property {(url: string, init?: any) => Promise<any>} [fetchImpl]
 * @property {boolean} [feedHit]
 * @property {number[]} [feedLines]
 * @property {boolean} [shortLinkHit]
 * @property {boolean} [shortLink]
 * @property {import('../core/types').HeuristicResult} [heuristic]
 * @property {NodeJS.ProcessEnv} [env]
 */
const DEFAULT_MIN_CONFIDENCE = 0.7;
const DEFAULT_MODEL = 'gpt-4o-mini';
const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_MAX_TOKENS = 400;
const DEFAULT_MAX_RETRIES = 2;
const MAX_RETRIES_LIMIT = 5;
const DEFAULT_DAILY_MAX_CALLS = 0;
const DEFAULT_RETRY_BASE_MS = 500;
const DEFAULT_RETRY_MAX_MS = 4000;
const MAX_RETRY_AFTER_MS = 30000;
const MAX_UNSUPPORTED_RESPONSE_FORMAT_ENTRIES = 256;
const DEFAULT_UNSUPPORTED_RESPONSE_FORMAT_TTL_MS = 30 * 60 * 1000;

const unsupportedResponseFormatByFetch = new WeakMap();
const unsupportedMaxTokensByFetch = new WeakMap();
const unsupportedTemperatureByFetch = new WeakMap();
const dailyBudgetByFetch = new WeakMap();

class DailyBudgetExceededError extends Error {
  constructor(limit) {
    super(`LLM daily call budget exceeded (${limit})`);
    this.name = 'DailyBudgetExceededError';
    this.code = 'LLM_DAILY_BUDGET_EXCEEDED';
  }
}

function envNumber(env, name, fallback) {
  const raw = env[name];
  if (raw == null || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

function positiveEnvNumber(env, name, fallback) {
  const n = envNumber(env, name, fallback);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function llmReviewEnabled(env = process.env) {
  return envFlag(env, 'LLM_REVIEW_ENABLED', true);
}

function llmReviewMinConfidence(env = process.env) {
  const raw = env && env.LLM_REVIEW_MIN_CONFIDENCE;
  if (raw == null || raw === '') return DEFAULT_MIN_CONFIDENCE;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 1) {
    throw new RangeError(
      `[ERROR] LLM_REVIEW_MIN_CONFIDENCE 必須介乎 0 與 1 之間（收到 ${JSON.stringify(String(raw))}）。\n` +
      `LLM_REVIEW_MIN_CONFIDENCE must be within [0, 1] (got ${JSON.stringify(String(raw))}).`,
    );
  }
  return n;
}

function llmReviewMaxTokens(env = process.env) {
  const raw = env && env.LLM_REVIEW_MAX_TOKENS;
  if (raw == null || raw === '') return DEFAULT_MAX_TOKENS;
  const trimmed = String(raw).trim();
  if (trimmed === '0' || trimmed.toLowerCase() === 'off') return 0;
  const n = /^[0-9]+$/.test(trimmed) ? Number(trimmed) : NaN;
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new RangeError(
      `[ERROR] LLM_REVIEW_MAX_TOKENS 必須係正整數，或者設 0／off 以略去 max_tokens（收到 ${JSON.stringify(String(raw))}）。\n` +
      `LLM_REVIEW_MAX_TOKENS must be a positive integer, or 0/off to omit max_tokens (got ${JSON.stringify(String(raw))}).`,
    );
  }
  return n;
}

function llmReviewMaxRetries(env = process.env) {
  const raw = env && env.LLM_REVIEW_MAX_RETRIES;
  if (raw == null || raw === '') return DEFAULT_MAX_RETRIES;
  const trimmed = String(raw).trim();
  const n = /^[0-9]+$/.test(trimmed) ? Number(trimmed) : NaN;
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new RangeError(
      `[ERROR] LLM_REVIEW_MAX_RETRIES 必須係非負整數（收到 ${JSON.stringify(String(raw))}）。\n` +
      `LLM_REVIEW_MAX_RETRIES must be a non-negative integer (got ${JSON.stringify(String(raw))}).`,
    );
  }
  return Math.min(n, MAX_RETRIES_LIMIT);
}

function llmReviewDailyMaxCalls(env = process.env) {
  const raw = env && env.LLM_REVIEW_DAILY_MAX_CALLS;
  if (raw == null || raw === '') return DEFAULT_DAILY_MAX_CALLS;
  const trimmed = String(raw).trim();
  const n = /^[0-9]+$/.test(trimmed) ? Number(trimmed) : NaN;
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new RangeError(
      `[ERROR] LLM_REVIEW_DAILY_MAX_CALLS 必須係非負整數（收到 ${JSON.stringify(String(raw))}）。\n` +
      `LLM_REVIEW_DAILY_MAX_CALLS must be a non-negative integer (got ${JSON.stringify(String(raw))}).`,
    );
  }
  return n;
}

function resolveMaxTokens(value) {
  if (value === 0) return 0;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '0' || trimmed.toLowerCase() === 'off') return 0;
  }
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.max(1, Math.floor(n)) : DEFAULT_MAX_TOKENS;
}

function resolveMaxRetries(value) {
  if (value == null || value === '') return DEFAULT_MAX_RETRIES;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_MAX_RETRIES;
  return Math.min(Math.floor(n), MAX_RETRIES_LIMIT);
}

function resolveDailyMaxCalls(value) {
  if (value == null || value === '') return DEFAULT_DAILY_MAX_CALLS;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_DAILY_MAX_CALLS;
  return Math.floor(n);
}

function resolveRetryTiming(value, fallback) {
  if (value == null || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function parseRetryAfterMs(value, nowMs = Date.now()) {
  if (value == null) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  if (/^[0-9]+(?:\.[0-9]+)?$/.test(raw)) {
    const seconds = Number(raw);
    if (!Number.isFinite(seconds) || seconds < 0) return null;
    return Math.min(Math.round(seconds * 1000), MAX_RETRY_AFTER_MS);
  }
  if (!/[A-Za-z]/.test(raw)) return null;
  const at = Date.parse(raw);
  if (!Number.isFinite(at)) return null;
  return Math.min(Math.max(0, at - nowMs), MAX_RETRY_AFTER_MS);
}

function computeRetryDelayMs(attempt, {
  baseMs = DEFAULT_RETRY_BASE_MS,
  maxMs = DEFAULT_RETRY_MAX_MS,
  random = Math.random,
} = {}) {
  const exp = Math.min(maxMs, baseMs * (2 ** attempt));
  const r = Math.min(1, Math.max(0, Number(random()) || 0));
  return Math.max(0, Math.round(exp / 2 + (r * exp) / 2));
}

function dailyBudgetKey(nowMs) {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function getDailyBudgetState(fetchImpl, key, cfg) {
  if (cfg && cfg.budgetState && typeof cfg.budgetState === 'object') return cfg.budgetState;
  if (typeof fetchImpl !== 'function') return null;
  let byKey = dailyBudgetByFetch.get(fetchImpl);
  if (!byKey) {
    byKey = new Map();
    dailyBudgetByFetch.set(fetchImpl, byKey);
  }
  let state = byKey.get(key);
  if (!state) {
    state = { day: '', count: 0 };
    byKey.set(key, state);
  }
  return state;
}


function resolveChatCompletionsUrl(apiUrl) {
  if (!apiUrl) return '';
  const trimmed = String(apiUrl).trim();
  if (!/^https?:\/\//i.test(trimmed) || !URL.canParse(trimmed)) return '';
  const [, address, suffix] = /** @type {RegExpExecArray} */ (/^([^?#]*)(.*)$/s.exec(trimmed));
  const base = address.replace(/\/+$/, '');
  if (/\/chat\/completions$/i.test(base)) return `${base}${suffix}`;
  // A base that already names its API version (`/v4`, `/v1beta/openai`) is complete.
  const versioned = /\/v\d+(?:\.\d+)*(?:(?:alpha|beta)\d*)?(?:\/|$)/i.test(new URL(base).pathname);
  return `${base}${versioned ? '' : '/v1'}/chat/completions${suffix}`;
}

/** @returns {LlmReviewOptions} */
function createLlmReviewConfig(env = process.env) {
  const apiUrl =
    env.LLM_REVIEW_API_URL ||
    env.OPENAI_BASE_URL ||
    env.OPENAI_API_BASE ||
    '';
  const apiKey = env.LLM_REVIEW_API_KEY || env.OPENAI_API_KEY || '';
  return {
    enabled: llmReviewEnabled(env),
    apiUrl,
    apiKey,
    model: env.LLM_REVIEW_MODEL || DEFAULT_MODEL,
    timeoutMs: positiveEnvNumber(env, 'LLM_REVIEW_TIMEOUT_MS', DEFAULT_TIMEOUT_MS),
    minConfidence: llmReviewMinConfidence(env),
    maxTokens: llmReviewMaxTokens(env),
    maxRetries: llmReviewMaxRetries(env),
    dailyMaxCalls: llmReviewDailyMaxCalls(env),
  };
}


function contentFromChatCompletion(json) {
  if (!json || typeof json !== 'object') return '';
  const choice = Array.isArray(json.choices) ? json.choices[0] : null;
  // Some local providers omit the reason. An explicitly unfinished answer is never a verdict.
  if (choice && 'finish_reason' in Object(choice) && choice.finish_reason !== 'stop') return '';
  if ('finish_reason' in json && json.finish_reason !== 'stop') return '';
  const message = choice && choice.message;
  if (message && typeof message.content === 'string') return message.content;
  if (typeof json.content === 'string') return json.content;
  return '';
}

function unsupportedResponseFormatKey(url, model) {
  return `${url}\0${model || ''}`;
}

function hasUnsupportedResponseFormat(fetchImpl, key, nowMs) {
  if (typeof fetchImpl !== 'function') return false;
  const unsupported = unsupportedResponseFormatByFetch.get(fetchImpl);
  if (!unsupported) return false;
  const expiresAt = unsupported.get(key);
  if (expiresAt == null) return false;
  if (nowMs >= expiresAt) {
    unsupported.delete(key);
    return false;
  }
  return true;
}

function rememberUnsupportedCapability(store, fetchImpl, key, nowMs, ttlMs) {
  if (typeof fetchImpl !== 'function' || ttlMs <= 0) return;
  let unsupported = store.get(fetchImpl);
  if (!unsupported) {
    unsupported = new Map();
    store.set(fetchImpl, unsupported);
  }
  unsupported.delete(key);
  if (unsupported.size >= MAX_UNSUPPORTED_RESPONSE_FORMAT_ENTRIES) {
    for (const [entryKey, expiresAt] of unsupported.entries()) {
      if (nowMs >= expiresAt) unsupported.delete(entryKey);
    }
  }
  if (unsupported.size >= MAX_UNSUPPORTED_RESPONSE_FORMAT_ENTRIES) {
    unsupported.delete(unsupported.keys().next().value);
  }
  unsupported.set(key, nowMs + ttlMs);
}

function rememberUnsupportedResponseFormat(fetchImpl, key, nowMs, ttlMs) {
  rememberUnsupportedCapability(unsupportedResponseFormatByFetch, fetchImpl, key, nowMs, ttlMs);
}

function hasUnsupportedMaxTokens(fetchImpl, key, nowMs) {
  if (typeof fetchImpl !== 'function') return false;
  const unsupported = unsupportedMaxTokensByFetch.get(fetchImpl);
  if (!unsupported) return false;
  const expiresAt = unsupported.get(key);
  if (expiresAt == null) return false;
  if (nowMs >= expiresAt) {
    unsupported.delete(key);
    return false;
  }
  return true;
}

function rememberUnsupportedMaxTokens(fetchImpl, key, nowMs, ttlMs) {
  rememberUnsupportedCapability(unsupportedMaxTokensByFetch, fetchImpl, key, nowMs, ttlMs);
}

function hasUnsupportedTemperature(fetchImpl, key, nowMs) {
  if (typeof fetchImpl !== 'function') return false;
  const unsupported = unsupportedTemperatureByFetch.get(fetchImpl);
  if (!unsupported) return false;
  const expiresAt = unsupported.get(key);
  if (expiresAt == null) return false;
  if (nowMs >= expiresAt) {
    unsupported.delete(key);
    return false;
  }
  return true;
}

function rememberUnsupportedTemperature(fetchImpl, key, nowMs, ttlMs) {
  rememberUnsupportedCapability(unsupportedTemperatureByFetch, fetchImpl, key, nowMs, ttlMs);
}

function rejectsMaxTokens(res) {
  if (!res || res.status !== 400) return false;
  return /\bmax_tokens\b|\bmax_completion_tokens\b/i.test(String(res.bodyText || ''));
}

function rejectsTemperature(res) {
  if (!res || res.status !== 400) return false;
  return /\btemperature\b/i.test(String(res.bodyText || ''));
}

function hasChatCompletionContent(res) {
  return Boolean(res && res.ok && contentFromChatCompletion(res.json));
}

async function postChatJson(url, baseBody, opts) {
  const fetchImpl = (opts && opts.fetchImpl) || globalThis.fetch;
  const nowMs = opts && typeof opts.now === 'function' ? opts.now() : Date.now();
  const ttlMs =
    opts && Number.isFinite(opts.unsupportedResponseFormatTtlMs)
      ? opts.unsupportedResponseFormatTtlMs
      : DEFAULT_UNSUPPORTED_RESPONSE_FORMAT_TTL_MS;
  const key = unsupportedResponseFormatKey(url, baseBody && baseBody.model);
  const hasMaxTokens = Boolean(baseBody && Object.prototype.hasOwnProperty.call(baseBody, 'max_tokens'));
  const hasTemperature = Boolean(baseBody && Object.prototype.hasOwnProperty.call(baseBody, 'temperature'));
  let useResponseFormat = !hasUnsupportedResponseFormat(fetchImpl, key, nowMs);
  let useMaxTokens = hasMaxTokens && !hasUnsupportedMaxTokens(fetchImpl, key, nowMs);
  let useTemperature = hasTemperature && !hasUnsupportedTemperature(fetchImpl, key, nowMs);
  let droppedResponseFormat = false;
  let droppedMaxTokens = false;
  let droppedTemperature = false;
  const send = () => {
    const body = { ...baseBody };
    if (!useMaxTokens) delete body.max_tokens;
    if (!useTemperature) delete body.temperature;
    if (useResponseFormat) body.response_format = { type: 'json_object' };
    return postChatCompletions(url, body, opts);
  };
  let res = await send();
  for (let retries = 0; res.status === 400 && retries < 4; retries += 1) {
    if (useMaxTokens && rejectsMaxTokens(res)) {
      useMaxTokens = false;
      droppedMaxTokens = true;
      res = await send();
      continue;
    }
    if (useTemperature && rejectsTemperature(res)) {
      useTemperature = false;
      droppedTemperature = true;
      res = await send();
      continue;
    }
    if (useResponseFormat) {
      useResponseFormat = false;
      droppedResponseFormat = true;
      res = await send();
      continue;
    }
    break;
  }
  if (hasChatCompletionContent(res)) {
    if (droppedResponseFormat) {
      rememberUnsupportedResponseFormat(fetchImpl, key, nowMs, ttlMs);
    }
    if (droppedMaxTokens) {
      rememberUnsupportedMaxTokens(fetchImpl, key, nowMs, ttlMs);
    }
    if (droppedTemperature) {
      rememberUnsupportedTemperature(fetchImpl, key, nowMs, ttlMs);
    }
  }
  return res;
}

async function postChatCompletions(url, body, { apiKey, timeoutMs, fetchImpl, beforeFetch, now }) {
  const headers = { 'content-type': 'application/json' };
  // Local servers (llama.cpp / Ollama) often have no auth; only send Bearer when set.
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  if (typeof beforeFetch === 'function') beforeFetch();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await res.text();
    let json = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    const retryAfterHeader = res.headers && typeof res.headers.get === 'function'
      ? res.headers.get('retry-after')
      : res.headers && (res.headers['retry-after'] ?? res.headers['Retry-After']);
    const nowMs = typeof now === 'function' ? now() : Date.now();
    return {
      ok: res.ok,
      status: res.status,
      json,
      bodyText: text,
      retryAfterMs: parseRetryAfterMs(retryAfterHeader, nowMs),
    };
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new Error('LLM review timeout', { cause: err });
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}




function isTransientHttpStatus(status) {
  return status === 429 || (Number.isInteger(status) && status >= 500 && status <= 599);
}

function isTransientNetworkError(err) {
  if (!err) return false;
  if (err.name === 'AbortError') return false;
  const message = err.message ? String(err.message) : String(err);
  return !/timeout/i.test(message);
}

function defaultRetrySleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * POST one already-masked system + user exchange. Returns `{ ok: true, content }` or
 * `{ ok: false, reason, extra }` with the shared fail-closed reasons. The only door to the
 * chat API, so a disabled config (`LLM_REVIEW_ENABLED=false`) stops every caller here.
 * @param {Record<string, any>} cfg
 * @param {string} systemPrompt
 * @param {import('../core/types').MaskedText} userContent
 */
async function requestMaskedChat(cfg, systemPrompt, userContent) {
  if (!cfg.enabled) return { ok: false, reason: 'disabled', extra: {} };
  const url = resolveChatCompletionsUrl(cfg.apiUrl);
  if (!url) return { ok: false, reason: 'missing_api_url', extra: {} };
  const fetchImpl = cfg.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') return { ok: false, reason: 'fetch_unavailable', extra: {} };
  const maxTokens = resolveMaxTokens(cfg.maxTokens);
  const maxRetries = resolveMaxRetries(cfg.maxRetries);
  const dailyMaxCalls = resolveDailyMaxCalls(cfg.dailyMaxCalls);
  const retryBaseMs = resolveRetryTiming(cfg.retryBaseMs, DEFAULT_RETRY_BASE_MS);
  const retryMaxMs = resolveRetryTiming(cfg.retryMaxMs, DEFAULT_RETRY_MAX_MS);
  const sleep = typeof cfg.sleep === 'function' ? cfg.sleep : defaultRetrySleep;
  const random = typeof cfg.random === 'function' ? cfg.random : Math.random;
  const now = typeof cfg.now === 'function' ? cfg.now : () => Date.now();
  const baseBody = {
    model: cfg.model || DEFAULT_MODEL,
    temperature: 0,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: String(userContent ?? '') },
    ],
  };
  if (maxTokens > 0) baseBody.max_tokens = maxTokens;
  const budgetKey = `${url}\0${baseBody.model}`;
  const budgetState = dailyMaxCalls > 0
    ? getDailyBudgetState(fetchImpl, budgetKey, cfg)
    : null;
  const beforeFetch = () => {
    if (!budgetState) return;
    const day = dailyBudgetKey(now());
    if (budgetState.day !== day) {
      budgetState.day = day;
      budgetState.count = 0;
    }
    if (budgetState.count >= dailyMaxCalls) {
      throw new DailyBudgetExceededError(dailyMaxCalls);
    }
    budgetState.count += 1;
  };

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      const res = await postChatJson(url, baseBody, {
        apiKey: cfg.apiKey,
        timeoutMs: cfg.timeoutMs || DEFAULT_TIMEOUT_MS,
        fetchImpl,
        beforeFetch,
        now,
      });
      if (res.ok) return { ok: true, content: contentFromChatCompletion(res.json) };
      if (!isTransientHttpStatus(res.status) || attempt >= maxRetries) {
        return { ok: false, reason: 'llm_http_error', extra: { status: res.status } };
      }
      const retryAfterMs = Number.isFinite(res.retryAfterMs) ? res.retryAfterMs : null;
      const delayMs = retryAfterMs != null
        ? retryAfterMs
        : computeRetryDelayMs(attempt, { baseMs: retryBaseMs, maxMs: retryMaxMs, random });
      await sleep(delayMs);
    } catch (err) {
      if (err instanceof DailyBudgetExceededError || (err && err.code === 'LLM_DAILY_BUDGET_EXCEEDED')) {
        return { ok: false, reason: 'daily_budget_exceeded', extra: {} };
      }
      const message = err && err.message ? err.message : String(err);
      if (!isTransientNetworkError(err) || attempt >= maxRetries) {
        const reason = /timeout/i.test(message) ? 'llm_timeout' : 'llm_error';
        return { ok: false, reason, extra: { error: message } };
      }
      const delayMs = computeRetryDelayMs(attempt, { baseMs: retryBaseMs, maxMs: retryMaxMs, random });
      await sleep(delayMs);
    }
  }
  // The final attempt always returns above; keep a fail-closed fallback for type narrowing.
  return { ok: false, reason: 'llm_error', extra: {} };
}


module.exports = {
  MAX_RETRIES_LIMIT,
  MAX_RETRY_AFTER_MS,
  llmReviewEnabled,
  llmReviewMinConfidence,
  llmReviewMaxTokens,
  llmReviewMaxRetries,
  llmReviewDailyMaxCalls,
  parseRetryAfterMs,
  computeRetryDelayMs,
  resolveChatCompletionsUrl,
  createLlmReviewConfig,
  llmReviewConfig: createLlmReviewConfig,
  DailyBudgetExceededError,
  requestMaskedChat,
  contentFromChatCompletion,
  postChatJson,
  postChatCompletions,
};
