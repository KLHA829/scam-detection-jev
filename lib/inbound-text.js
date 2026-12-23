'use strict';

const {
  nfkcWithOffsetMap,
  replaceIdeographicDots,
  extractUrlCandidatesFromNormalized,
} = require('./url-extract');
const { curatedMaliciousSpans } = require('./link-rules');

const TRUNCATION_MARKER = '[TRUNCATED]';
const MARKER_LINE = `\n${TRUNCATION_MARKER}\n`;
const DEFAULT_INBOUND_MESSAGE_MAX_CHARS = 1024;
const MIN_INBOUND_MESSAGE_MAX_CHARS = 64;
const URL_EXCERPT_CONTEXT_CHARS = 60;
const MAX_URL_EXCERPT_CHARS = 240;

function resolveInboundMaxChars(env = process.env) {
  const raw = env && env.INBOUND_MESSAGE_MAX_CHARS;
  if (raw == null || raw === '') return DEFAULT_INBOUND_MESSAGE_MAX_CHARS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_INBOUND_MESSAGE_MAX_CHARS;
  return Math.max(MIN_INBOUND_MESSAGE_MAX_CHARS, Math.floor(n));
}

function isLowSurrogate(code) {
  return code >= 0xdc00 && code <= 0xdfff;
}

function sliceHead(src, length) {
  let end = Math.max(0, Math.min(src.length, length));
  if (end > 0 && end < src.length && isLowSurrogate(src.charCodeAt(end))) end -= 1;
  return src.slice(0, end);
}

function sliceTail(src, length) {
  let start = Math.max(0, src.length - Math.max(0, length));
  if (start > 0 && start < src.length && isLowSurrogate(src.charCodeAt(start))) start += 1;
  return src.slice(start);
}

function mergeRanges(ranges) {
  const sorted = ranges
    .filter((range) => range && range.end > range.start)
    .sort((a, b) => a.start - b.start || b.end - a.end);
  const merged = [];
  for (const range of sorted) {
    const previous = merged[merged.length - 1];
    if (previous && range.start <= previous.end) {
      if (range.end > previous.end) previous.end = range.end;
      if (range.malicious) previous.malicious = true;
      continue;
    }
    merged.push({ ...range });
  }
  return merged;
}

function extractLinkRanges(raw) {
  const ranges = [];
  try {
    const { nfkc, mapStart, mapEnd } = nfkcWithOffsetMap(raw);
    const body = replaceIdeographicDots(nfkc);
    for (const candidate of extractUrlCandidatesFromNormalized(body, false)) {
      if (!candidate || candidate.start < 0 || candidate.end <= candidate.start) continue;
      if (candidate.end > mapEnd.length) continue;
      const start = mapStart[candidate.start];
      const end = mapEnd[candidate.end - 1];
      if (Number.isInteger(start) && Number.isInteger(end) && end > start && end <= raw.length) {
        ranges.push({ start, end, malicious: false });
      }
    }
  } catch {}
  try {
    for (const span of curatedMaliciousSpans(raw)) {
      if (span && span.start >= 0 && span.end > span.start && span.end <= raw.length) {
        ranges.push({ start: span.start, end: span.end, malicious: true });
      }
    }
  } catch {}
  return mergeRanges(ranges);
}

function excerptForRange(raw, range, maxLen) {
  const urlLen = range.end - range.start;
  if (urlLen >= maxLen) return raw.slice(range.start, range.start + maxLen).replace(/\s+/g, ' ').trim();
  const context = Math.min(URL_EXCERPT_CONTEXT_CHARS, Math.floor((maxLen - urlLen) / 2));
  const from = Math.max(0, range.start - context);
  const to = Math.min(raw.length, range.end + context);
  return raw.slice(from, Math.min(to, from + maxLen)).replace(/\s+/g, ' ').trim();
}

function selectExcerpts(raw, budget) {
  if (budget < 16) return [];
  const ranges = extractLinkRanges(raw).sort(
    (a, b) => Number(Boolean(b.malicious)) - Number(Boolean(a.malicious)) || a.start - b.start,
  );
  const chosen = [];
  const seen = new Set();
  let used = 0;
  for (const range of ranges) {
    const separator = chosen.length ? 1 : 0;
    const remaining = budget - used - separator;
    if (remaining < 16) continue;
    const text = excerptForRange(raw, range, Math.min(MAX_URL_EXCERPT_CHARS, remaining));
    if (!text || seen.has(text)) continue;
    if (used + separator + text.length > budget) continue;
    seen.add(text);
    chosen.push({ start: range.start, text });
    used += separator + text.length;
  }
  return chosen.sort((a, b) => a.start - b.start).map(({ text }) => text);
}

/**
 * Bound one inbound message for storage and for the local mask worker. Head and
 * tail survive, and URL/malicious-host excerpts from the omitted middle are
 * kept in place. Long text is never passed through untouched.
 * @param {unknown} text
 * @param {{ env?: NodeJS.ProcessEnv, maxChars?: number }} [options]
 * @returns {string}
 */
function truncateInboundText(text, { env = process.env, maxChars } = {}) {
  const src = String(text == null ? '' : text);
  const requested = typeof maxChars === 'number' && Number.isFinite(maxChars)
    ? maxChars
    : resolveInboundMaxChars(env);
  const limit = Math.max(MIN_INBOUND_MESSAGE_MAX_CHARS, Math.floor(requested));
  if (src.length <= limit) return src;
  const excerpts = selectExcerpts(src, Math.floor((limit - 2 * MARKER_LINE.length) * 0.45));
  if (!excerpts.length) {
    const available = Math.max(0, limit - MARKER_LINE.length);
    const headLength = Math.ceil(available * 0.6);
    return `${sliceHead(src, headLength)}${MARKER_LINE}${sliceTail(src, available - headLength)}`;
  }
  const section = excerpts.join('\n');
  const available = Math.max(0, limit - 2 * MARKER_LINE.length - section.length);
  const headLength = Math.ceil(available * 0.6);
  return `${sliceHead(src, headLength)}${MARKER_LINE}${section}${MARKER_LINE}${sliceTail(src, available - headLength)}`;
}

module.exports = {
  DEFAULT_INBOUND_MESSAGE_MAX_CHARS,
  MAX_URL_EXCERPT_CHARS,
  MIN_INBOUND_MESSAGE_MAX_CHARS,
  TRUNCATION_MARKER,
  resolveInboundMaxChars,
  truncateInboundText,
};
