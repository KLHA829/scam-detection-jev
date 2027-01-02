'use strict';

const {
  normalizeForUrlScan,
  extractUrlCandidatesFromNormalized,
} = require('./url-extract');

const TRUNCATION_MARKER = '[TRUNCATED]';
const MARKER_LINE = `\n${TRUNCATION_MARKER}\n`;
const DEFAULT_INBOUND_MESSAGE_MAX_CHARS = 1024;
const MIN_INBOUND_MESSAGE_MAX_CHARS = 64;
const URL_EXCERPT_CONTEXT_CHARS = 60;
const MAX_URL_EXCERPT_CHARS = 240;
const MAX_TOKEN_SNAP_CHARS = 32;

function resolveInboundMaxChars(env = process.env) {
  const raw = env && env.INBOUND_MESSAGE_MAX_CHARS;
  if (raw == null || raw === '') return DEFAULT_INBOUND_MESSAGE_MAX_CHARS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_INBOUND_MESSAGE_MAX_CHARS;
  return Math.max(MIN_INBOUND_MESSAGE_MAX_CHARS, Math.floor(n));
}

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code) {
  return code >= 0xdc00 && code <= 0xdfff;
}

function snapSurrogateStart(src, index) {
  if (
    index > 0 &&
    index < src.length &&
    isLowSurrogate(src.charCodeAt(index)) &&
    isHighSurrogate(src.charCodeAt(index - 1))
  ) {
    return index + 1;
  }
  return index;
}

function snapSurrogateEnd(src, index) {
  if (
    index > 0 &&
    index < src.length &&
    isHighSurrogate(src.charCodeAt(index - 1)) &&
    isLowSurrogate(src.charCodeAt(index))
  ) {
    return index - 1;
  }
  return index;
}

function isTokenChar(src, index) {
  const code = src.charCodeAt(index);
  return (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a);
}

function snapHeadEnd(src, end) {
  if (end <= 0 || end >= src.length) return end;
  if (!isTokenChar(src, end - 1) || !isTokenChar(src, end)) return end;
  const original = end;
  let snapped = end;
  while (snapped > 0 && isTokenChar(src, snapped - 1)) snapped -= 1;
  return original - snapped > MAX_TOKEN_SNAP_CHARS ? original : snapped;
}

function snapTailStart(src, start) {
  if (start <= 0 || start >= src.length) return start;
  if (!isTokenChar(src, start - 1) || !isTokenChar(src, start)) return start;
  const original = start;
  let snapped = start;
  while (snapped < src.length && isTokenChar(src, snapped)) snapped += 1;
  return snapped - original > MAX_TOKEN_SNAP_CHARS ? original : snapped;
}

function sliceHead(src, length, ranges = []) {
  let end = Math.max(0, Math.min(src.length, length));
  if (end > 0 && end < src.length && isLowSurrogate(src.charCodeAt(end))) end -= 1;
  end = snapHeadEnd(src, end);
  for (const range of ranges) {
    if (range.start < end && end < range.end) {
      end = range.start;
      break;
    }
  }
  end = snapSurrogateEnd(src, end);
  return src.slice(0, end);
}

function sliceTail(src, length, ranges = []) {
  let start = Math.max(0, src.length - Math.max(0, length));
  if (start > 0 && start < src.length && isLowSurrogate(src.charCodeAt(start))) start += 1;
  start = snapTailStart(src, start);
  for (const range of ranges) {
    if (range.start < start && start < range.end) {
      start = range.end;
      break;
    }
  }
  start = snapSurrogateStart(src, start);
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
      if (range.feed) previous.feed = true;
      continue;
    }
    merged.push({ ...range });
  }
  return merged;
}

/**
 * @param {string} raw
 * @param {{ isMaliciousHost?: (hostname: string) => boolean, isFeedHost?: (hostname: string) => boolean }} [options]
 */
function extractLinkRanges(raw, { isMaliciousHost, isFeedHost } = {}) {
  const ranges = [];
  try {
    const { body, mapStart, mapEnd } = normalizeForUrlScan(raw);
    for (const candidate of extractUrlCandidatesFromNormalized(body, false)) {
      if (!candidate || candidate.start < 0 || candidate.end <= candidate.start) continue;
      if (candidate.end > mapEnd.length) continue;
      const start = mapStart[candidate.start];
      const end = mapEnd[candidate.end - 1];
      if (Number.isInteger(start) && Number.isInteger(end) && end > start && end <= raw.length) {
        const hostname = candidate.url && candidate.url.hostname;
        let malicious = false;
        let feed = false;
        if (hostname && typeof isMaliciousHost === 'function') {
          try { malicious = Boolean(isMaliciousHost(hostname)); } catch { malicious = false; }
        }
        if (hostname && typeof isFeedHost === 'function') {
          try { feed = Boolean(isFeedHost(hostname)); } catch { feed = false; }
        }
        ranges.push({ start, end, malicious, feed });
      }
    }
  } catch { /* malformed text yields no URL candidates */ }
  return mergeRanges(ranges);
}

function findHostRangeInUrl(urlText) {
  if (!urlText) return null;
  let authorityStart = 0;
  const scheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:[/\\]+/.exec(urlText);
  if (scheme) authorityStart = scheme[0].length;
  else if (urlText.startsWith('//')) authorityStart = 2;
  let authorityEnd = authorityStart;
  while (authorityEnd < urlText.length && !/[/?#\s]/.test(urlText[authorityEnd])) authorityEnd += 1;
  if (authorityEnd <= authorityStart) return null;
  const authority = urlText.slice(authorityStart, authorityEnd);
  const at = authority.lastIndexOf('@');
  const hostStart = authorityStart + (at >= 0 ? at + 1 : 0);
  let hostEnd = authorityEnd;
  const host = urlText.slice(hostStart, hostEnd);
  if (!host) return null;
  if (host.startsWith('[')) {
    const close = host.indexOf(']');
    if (close > 0) hostEnd = hostStart + close + 1;
  } else {
    const colon = host.lastIndexOf(':');
    if (colon > 0 && /^\d+$/.test(host.slice(colon + 1))) hostEnd = hostStart + colon;
  }
  if (hostEnd <= hostStart) return null;
  return { start: hostStart, end: hostEnd };
}

function isUrlChar(ch) {
  return Boolean(ch) && /[A-Za-z0-9._~:/?#@%\\-]/.test(ch);
}

function anchoredExcerpt(raw, range, hostStart, hostEnd, maxLen) {
  const hostLen = hostEnd - hostStart;
  let start = hostStart;
  if (hostLen > maxLen) {
    const cutStart = hostEnd - maxLen;
    const dot = raw.indexOf('.', cutStart);
    if (dot >= 0 && dot + 1 < hostEnd) {
      const nextDot = raw.indexOf('.', dot + 1);
      start = nextDot >= 0 && nextDot < hostEnd ? dot + 1 : Math.max(hostStart, cutStart);
    } else {
      start = Math.max(hostStart, cutStart);
    }
    while (start < hostEnd && (raw[start] === '.' || raw[start] === '-')) start += 1;
    const remainingDot = raw.indexOf('.', start);
    if (remainingDot === -1 || remainingDot >= hostEnd) return '';
  } else if (range.start < hostStart) {
    const headLen = hostEnd - range.start;
    const rangeText = raw.slice(range.start, range.end);
    if (headLen <= maxLen && /^[a-zA-Z][a-zA-Z0-9+.-]*:[\\/]+/.test(rangeText)) {
      start = range.start;
    }
  }
  start = snapSurrogateStart(raw, start);
  const end = snapSurrogateEnd(raw, Math.min(Math.max(range.end, hostEnd), start + maxLen));
  if (end <= start) return '';
  return raw.slice(start, end).replace(/\s+/g, ' ').trim();
}

function excerptForRange(raw, range, maxLen) {
  const urlLen = range.end - range.start;
  const urlText = raw.slice(range.start, range.end);
  const host = findHostRangeInUrl(urlText);
  const hostStart = range.start + (host ? host.start : 0);
  const hostEnd = range.start + (host ? host.end : urlText.length);
  const before = range.start > 0 ? raw[range.start - 1] : '';
  const startsInsideUrl = Boolean(host) && range.start > 0 && isUrlChar(before);
  if (hostStart < hostEnd && (urlLen >= maxLen || startsInsideUrl)) {
    return anchoredExcerpt(raw, range, hostStart, hostEnd, maxLen);
  }
  const context = Math.min(URL_EXCERPT_CONTEXT_CHARS, Math.floor((maxLen - urlLen) / 2));
  const from = snapSurrogateStart(raw, Math.max(0, range.start - context));
  const to = Math.min(raw.length, range.end + context);
  const end = snapSurrogateEnd(raw, Math.min(to, from + maxLen));
  if (end <= from) return '';
  return raw.slice(from, end).replace(/\s+/g, ' ').trim();
}

/**
 * @param {string} raw
 * @param {number} budget
 * @param {Array<{ start: number, end: number, malicious?: boolean, feed?: boolean }> | null} [linkRanges]
 */
function selectExcerpts(raw, budget, linkRanges = null) {
  if (budget < 16) return [];
  const ranges = (linkRanges || extractLinkRanges(raw)).slice().sort(
    (a, b) =>
      Number(Boolean(b.malicious)) - Number(Boolean(a.malicious)) ||
      Number(Boolean(b.feed)) - Number(Boolean(a.feed)) ||
      a.start - b.start,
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
 * tail survive, and URL excerpts from the omitted middle are kept in place. Long
 * text is never passed through untouched.
 * @param {unknown} text
 * @param {{
 *   env?: NodeJS.ProcessEnv,
 *   maxChars?: number,
 *   isMaliciousHost?: (hostname: string) => boolean,
 *   isFeedHost?: (hostname: string) => boolean,
 * }} [options]
 * @returns {string}
 */
function truncateInboundText(text, {
  env = process.env,
  maxChars,
  isMaliciousHost,
  isFeedHost,
} = {}) {
  const src = String(text == null ? '' : text);
  const requested = typeof maxChars === 'number' && Number.isFinite(maxChars)
    ? maxChars
    : resolveInboundMaxChars(env);
  const limit = Math.max(MIN_INBOUND_MESSAGE_MAX_CHARS, Math.floor(requested));
  if (src.length <= limit) return src;
  const ranges = extractLinkRanges(src, { isMaliciousHost, isFeedHost });
  const excerpts = selectExcerpts(src, Math.floor((limit - 2 * MARKER_LINE.length) * 0.45), ranges);
  if (!excerpts.length) {
    const available = Math.max(0, limit - MARKER_LINE.length);
    const headLength = Math.ceil(available * 0.6);
    return `${sliceHead(src, headLength, ranges)}${MARKER_LINE}${sliceTail(src, available - headLength, ranges)}`;
  }
  const section = excerpts.join('\n');
  const available = Math.max(0, limit - 2 * MARKER_LINE.length - section.length);
  const headLength = Math.ceil(available * 0.6);
  return `${sliceHead(src, headLength, ranges)}${MARKER_LINE}${section}${MARKER_LINE}${sliceTail(src, available - headLength, ranges)}`;
}

module.exports = {
  DEFAULT_INBOUND_MESSAGE_MAX_CHARS,
  TRUNCATION_MARKER,
  resolveInboundMaxChars,
  truncateInboundText,
};
