'use strict';

const { parseJsonBody } = require('../../core/json-body');

const DEFAULT_TIMEOUT_MS = 15000;

function parseTimeoutMs(raw, fallback = DEFAULT_TIMEOUT_MS) {
  if (raw == null || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function parseSseBlock(block) {
  let id = '';
  let event = 'message';
  const dataLines = [];
  for (const rawLine of block.split(/\r?\n/)) {
    if (!rawLine || rawLine.startsWith(':')) continue;
    const colon = rawLine.indexOf(':');
    const field = colon >= 0 ? rawLine.slice(0, colon) : rawLine;
    let value = colon >= 0 ? rawLine.slice(colon + 1) : '';
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'id') id = value;
    else if (field === 'event') event = value;
    else if (field === 'data') dataLines.push(value);
  }
  if (dataLines.length === 0) return null;
  try {
    return { id, event, payload: JSON.parse(dataLines.join('\n')) };
  } catch {
    return null;
  }
}

async function apiRequest(ctx, method, urlPath, body) {
  if (!ctx.baseUrl) throw new Error('wa-bridge is not initialized');
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ctx.timeoutMs);
  try {
    /** @type {Record<string, string>} */
    const headers = {};
    if (ctx.token) headers.Authorization = `Bearer ${ctx.token}`;
    if (method !== 'GET' && ctx.sessionId) headers['X-WA-Session'] = ctx.sessionId;
    /** @type {RequestInit} */
    const init = { method, headers, signal: ac.signal };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const res = await ctx.fetchImpl(`${ctx.baseUrl}${urlPath}`, init);
    const json = parseJsonBody(await res.text());
    if (!res.ok) {
      const msg = (json && json.error) || `wa-bridge HTTP ${res.status}`;
      const err = new Error(msg);
      /** @type {any} */ (err).status = res.status;
      throw err;
    }
    return json;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  parseTimeoutMs,
  parseSseBlock,
  apiRequest,
};
