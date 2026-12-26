'use strict';

const { parseJsonBody } = require('../core/json-body');

class JevlikeError extends Error {
  constructor(status, bodyText) {
    super(
      `jevlike HTTP ${status}${bodyText ? `: ${String(bodyText).slice(0, 200)}` : ''}`,
    );
    this.name = 'JevlikeError';
    this.status = status;
    this.bodyText = bodyText;
  }
}

function resolveTimeoutMs(value) {
  if (value == null || value === '') return 30000;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 30000;
  return n;
}

function trimBaseUrl(baseURL) {
  return String(baseURL || '').replace(/\/+$/, '') ||
    'http://127.0.0.1:8766';
}

function resolveMaskUrl(baseURL) {
  let trimmed = trimBaseUrl(baseURL);
  if (/\/v1\/mask$/i.test(trimmed)) return trimmed;
  trimmed = trimmed.replace(/\/(?:v1\/score|score|predict|v1)$/i, '');
  return `${trimmed}/v1/mask`;
}

function resolveHealthUrl(baseURL) {
  let trimmed = trimBaseUrl(baseURL);
  trimmed = trimmed.replace(/\/(?:v1\/mask|v1\/score|score|predict|v1)$/i, '');
  return `${trimmed}/health`;
}

function assertCompleteMask(texts, rows) {
  if (!Array.isArray(rows) || rows.length !== texts.length) {
    throw new JevlikeError(200, 'incomplete mask');
  }
  for (let i = 0; i < texts.length; i += 1) {
    const row = rows[i];
    const text = texts[i];
    if (!row || typeof row !== 'object' || !Array.isArray(row.spans)) {
      throw new JevlikeError(200, 'incomplete mask');
    }
    for (const span of row.spans) {
      if (
        !span ||
        !Number.isInteger(span.start) ||
        !Number.isInteger(span.end) ||
        span.start < 0 ||
        span.end <= span.start ||
        span.end > text.length
      ) {
        throw new JevlikeError(200, 'incomplete mask');
      }
    }
  }
}

class JevlikeClient {
  /**
   * @param {Object} [options]
   * @param {string} [options.baseURL]
   * @param {string} [options.apiKey]
   * @param {number|string} [options.timeoutMs]
   * @param {(url: string, init?: any) => Promise<any>} [options.fetchImpl]
   * @param {NodeJS.ProcessEnv} [options.env]
   */
  constructor({
    baseURL,
    apiKey,
    timeoutMs,
    fetchImpl,
    env = process.env,
  } = {}) {
    this.baseURL = String(
      baseURL || env.JEVLIKE_BASE_URL || 'http://127.0.0.1:8766',
    );
    this.apiKey = String(apiKey ?? env.JEVLIKE_API_KEY ?? '').trim();
    this.timeoutMs = resolveTimeoutMs(timeoutMs ?? env.JEVLIKE_TIMEOUT_MS ?? 30000);
    this.fetchImpl = fetchImpl || globalThis.fetch;
    if (typeof this.fetchImpl !== 'function') {
      throw new Error('fetch is not available');
    }
  }

  async _request(method, url, body) {
    const headers = {};
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (this.apiKey) {
      headers.authorization = `Bearer ${this.apiKey}`;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await res.text();
      return { ok: res.ok, status: res.status, json: parseJsonBody(text), bodyText: text };
    } catch (err) {
      if (err && err.name === 'AbortError') {
        throw new Error('jevlike timeout', { cause: err });
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async _post(url, body) {
    return this._request('POST', url, body);
  }

  /**
   * Check the local worker is loaded and serving a PII mask head.
   * Throws JevlikeError unless GET /health reports ok === true and pii_mask === true.
   */
  async health() {
    const url = resolveHealthUrl(this.baseURL);
    const res = await this._request('GET', url);
    if (
      !res.ok ||
      !res.json ||
      res.json.ok !== true ||
      res.json.pii_mask !== true
    ) {
      throw new JevlikeError(res.status || 0, res.bodyText);
    }
    return res.json;
  }

  /**
   * Ask the local worker which character ranges to hide.
   * The response must not be forwarded. Apply the spans locally as typed placeholders.
   * A 200 that does not name a span list for every message is a failed mask.
   */
  async maskMessages(messages) {
    const url = resolveMaskUrl(this.baseURL);
    const list = Array.isArray(messages) ? messages.map((item) => String(item == null ? '' : item)) : [];
    const res = await this._post(url, { messages: list });
    if (!res.ok || !res.json || !Array.isArray(res.json.messages)) {
      throw new JevlikeError(res.status || 0, res.bodyText);
    }
    assertCompleteMask(list, res.json.messages);
    return res.json;
  }
}

function createMaskClient(env = process.env, extras = {}) {
  return new JevlikeClient({ env, ...extras });
}

module.exports = {
  JevlikeClient,
  JevlikeError,
  createMaskClient,
  resolveHealthUrl,
  resolveMaskUrl,
};
