// @ts-check
'use strict';

const log = require('../core/log');

/** Critical operational events only; never per-message or contact-derived alerts. */
const EVENTS = Object.freeze([
  'wa_logged_out',
  'wa_disconnected',
  'bridge_auth_failure',
  'mask_worker_down',
  'llm_outage',
  'state_corrupt',
]);
const EVENT_SET = new Set(EVENTS);

const DEFAULT_COOLDOWN_MS = 5 * 60 * 1000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 5 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 10000;

/** Safe static details used when a caller does not supply a code-like reason. */
const EVENT_DETAILS = Object.freeze({
  wa_logged_out: 'whatsapp_logged_out',
  wa_disconnected: 'whatsapp_disconnected',
  bridge_auth_failure: 'bridge_auth_failure',
  mask_worker_down: 'mask_worker_down',
  llm_outage: 'llm_outage',
  state_corrupt: 'state_file_corrupt',
});

/** @param {unknown} hostname */
function isLoopbackHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost' || host === '127.0.0.1' || host === '::1';
}

/**
 * Accept HTTPS anywhere, or plain HTTP only for loopback test endpoints.
 * @param {unknown} raw
 * @returns {string}
 */
function parseAlertUrl(raw) {
  if (raw == null) return '';
  const value = String(raw).trim();
  if (!value) return '';
  let url;
  try {
    url = new URL(value);
  } catch {
    return '';
  }
  if (url.protocol === 'https:') return url.toString();
  if (url.protocol === 'http:' && isLoopbackHost(url.hostname)) return url.toString();
  return '';
}

/**
 * Keep alert detail PII-free: only short code-like tokens with no long digit runs.
 * Anything else is replaced by a static event code.
 * @param {string} event
 * @param {unknown} detail
 * @returns {string}
 */
function safeDetail(event, detail) {
  if (typeof detail === 'string') {
    const value = detail.trim();
    if (/^[a-z][a-z0-9_]{0,79}$/.test(value) && value.includes('_') && !/\d{4,}/.test(value)) {
      return value;
    }
  }
  return EVENT_DETAILS[event] || 'operational_event';
}

/** @param {unknown} raw @param {number} fallback */
function positiveInt(raw, fallback) {
  if (raw == null || String(raw).trim() === '') return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/**
 * @typedef {Object} CaregiverAlertOptions
 * @property {NodeJS.ProcessEnv} [env]
 * @property {((url: string, init?: any) => Promise<any>) | null} [fetchImpl]
 * @property {() => number} [now]
 * @property {number} [cooldownMs]
 * @property {number} [timeoutMs]
 * @property {typeof setInterval} [intervalFn]
 * @property {typeof clearInterval} [clearIntervalFn]
 * @property {typeof log} [logImpl]
 */

/**
 * Build an out-of-band alert helper. Both destinations are optional and off
 * when unset. Payloads contain only `{ event, timestamp, detail }`.
 * @param {CaregiverAlertOptions} [options]
 */
function createCaregiverAlert({
  env = process.env,
  fetchImpl = typeof fetch === 'function' ? fetch.bind(globalThis) : null,
  now = () => Date.now(),
  cooldownMs = DEFAULT_COOLDOWN_MS,
  timeoutMs,
  intervalFn = setInterval,
  clearIntervalFn = clearInterval,
  logImpl = log,
} = {}) {
  const rawWebhook = env && env.CAREGIVER_ALERT_WEBHOOK_URL;
  const rawHeartbeat = env && env.HEARTBEAT_PING_URL;
  const webhookUrl = parseAlertUrl(rawWebhook);
  const heartbeatUrl = parseAlertUrl(rawHeartbeat);
  const heartbeatIntervalMs = positiveInt(
    env && env.HEARTBEAT_INTERVAL_MS,
    DEFAULT_HEARTBEAT_INTERVAL_MS,
  );
  const requestTimeoutMs = positiveInt(
    timeoutMs ?? (env && env.CAREGIVER_ALERT_TIMEOUT_MS),
    DEFAULT_TIMEOUT_MS,
  );
  const cooldown = Number.isFinite(cooldownMs) && cooldownMs >= 0
    ? cooldownMs
    : DEFAULT_COOLDOWN_MS;
  if (String(rawWebhook || '').trim() && !webhookUrl) {
    logImpl.warn('caregiver alert webhook URL ignored (must be https or loopback http)');
  }
  if (String(rawHeartbeat || '').trim() && !heartbeatUrl) {
    logImpl.warn('heartbeat URL ignored (must be https or loopback http)');
  }

  /** @type {Map<string, number>} */
  const lastSent = new Map();
  /** @type {Set<string>} */
  const inFlight = new Set();
  let inFlightHeartbeat = false;
  /** @type {ReturnType<typeof setInterval> | null} */
  let heartbeatTimer = null;

  /**
   * @param {string} url
   * @param {any} init
   * @returns {Promise<any>}
   */
  async function fetchWithTimeout(url, init) {
    if (typeof fetchImpl !== 'function') {
      throw Object.assign(new Error('fetch unavailable'), { code: 'request_failed' });
    }
    const controller = new AbortController();
    let timedOut = false;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let timer = null;
    const timeoutError = Object.assign(new Error('caregiver alert request timeout'), {
      code: 'timeout',
    });
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(timeoutError);
        controller.abort(timeoutError);
      }, requestTimeoutMs);
    });
    try {
      return await Promise.race([
        fetchImpl(url, { ...init, signal: controller.signal }),
        timeoutPromise,
      ]);
    } catch (err) {
      if (timedOut) throw timeoutError;
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Send one rate-limited, PII-free critical event alert.
   * @param {string} event
   * @param {unknown} [detail]
   * @returns {Promise<boolean>}
   */
  async function notify(event, detail) {
    if (!EVENT_SET.has(event)) {
      logImpl.warn('unknown caregiver alert event ignored');
      return false;
    }
    if (!webhookUrl || typeof fetchImpl !== 'function') return false;
    if (inFlight.has(event)) return false;
    const at = now();
    const last = lastSent.get(event);
    if (last != null && at - last < cooldown) return false;
    inFlight.add(event);
    const payload = {
      event,
      timestamp: new Date(at).toISOString(),
      detail: safeDetail(event, detail),
    };
    try {
      const res = await fetchWithTimeout(webhookUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (res && res.ok === false) {
        logImpl.warn('caregiver alert webhook rejected', { event, status: res.status });
        return false;
      }
      lastSent.set(event, at);
      return true;
    } catch (err) {
      logImpl.warn('caregiver alert webhook failed', {
        event,
        code: err && err.code ? err.code : 'request_failed',
      });
      return false;
    } finally {
      inFlight.delete(event);
    }
  }

  /** @returns {Promise<boolean>} */
  async function pingHeartbeat() {
    if (!heartbeatUrl || typeof fetchImpl !== 'function') return false;
    if (inFlightHeartbeat) return false;
    inFlightHeartbeat = true;
    try {
      const res = await fetchWithTimeout(heartbeatUrl, { method: 'GET' });
      if (res && res.ok === false) {
        logImpl.warn('heartbeat ping rejected', { status: res.status });
        return false;
      }
      return true;
    } catch (err) {
      logImpl.warn('heartbeat ping failed', {
        code: err && err.code ? err.code : 'request_failed',
      });
      return false;
    } finally {
      inFlightHeartbeat = false;
    }
  }

  /**
   * Ping only while `isHealthy()` stays true.
   * @param {{ isHealthy?: () => boolean }} [options]
   * @returns {() => void} stop function
   */
  function startHeartbeat({ isHealthy = () => false } = {}) {
    if (!heartbeatUrl || heartbeatTimer) return () => {};
    heartbeatTimer = intervalFn(() => {
      if (isHealthy()) void pingHeartbeat();
    }, heartbeatIntervalMs);
    heartbeatTimer?.unref?.();
    return stopHeartbeat;
  }

  function stopHeartbeat() {
    if (!heartbeatTimer) return;
    clearIntervalFn(heartbeatTimer);
    heartbeatTimer = null;
  }

  return {
    notify,
    pingHeartbeat,
    startHeartbeat,
    stopHeartbeat,
    config: {
      webhookEnabled: Boolean(webhookUrl),
      heartbeatEnabled: Boolean(heartbeatUrl),
      heartbeatIntervalMs,
      timeoutMs: requestTimeoutMs,
    },
  };
}

/** @type {ReturnType<typeof createCaregiverAlert> | null} */
let defaultAlert = null;

/**
 * Process-wide helper for low-level modules (e.g. corrupt state detection).
 * @param {string} event
 * @param {unknown} [detail]
 */
function notifyOperationalEvent(event, detail) {
  if (!defaultAlert) defaultAlert = createCaregiverAlert({ env: process.env });
  return defaultAlert.notify(event, detail);
}

module.exports = {
  EVENTS,
  DEFAULT_COOLDOWN_MS,
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_TIMEOUT_MS,
  isLoopbackHost,
  parseAlertUrl,
  safeDetail,
  createCaregiverAlert,
  notifyOperationalEvent,
};
