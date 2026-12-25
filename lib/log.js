// @ts-check
'use strict';

const crypto = require('node:crypto');

const LEVELS = {
  SCAN: '[SCAN]',
  WARN: '[WARN]',
  INFO: '[INFO]',
  OK: '[OK]',
  ERROR: '[ERROR]',
};

// Per-process salt: identifiers are linkable within one run, not across runs.
const PROCESS_SALT = crypto.randomBytes(16);
const HASHED_ID_RE = /^id#[0-9a-f]{8}$/;
const TEXT_REDACT_RE = new RegExp(
  [
    '(id#[0-9a-f]{8})',
    '([A-Za-z0-9_.:+-]+@(?:c\\.us|s\\.whatsapp\\.net|lid|g\\.us|broadcast|newsletter)\\b)',
    '(\\b\\d{4}-\\d{2}-\\d{2}(?:[T ]\\d{2}:\\d{2}(?::\\d{2}(?:\\.\\d+)?)?(?:[Zz]|[+-]\\d{2}:?\\d{2})?)?\\b)',
    '(\\b(?:\\d{4}[-/]\\d{1,2}[-/]\\d{1,2}|\\d{1,2}[-/]\\d{1,2}[-/]\\d{2,4})\\b)',
    '((?<!\\d)\\(?\\+?\\d(?:[\\s().-]*\\d){6,14}\\)?(?!\\d))',
  ].join('|'),
  'gi',
);
const REDACTED = '[redacted]';

const ID_KEYS = new Set([
  'chatId',
  'chatIds',
  'from',
  'to',
  'digits',
  'formattedNumber',
  'phone',
  'phoneNumber',
  'number',
  'jid',
  'wid',
  'lid',
  'senderId',
  'author',
  'owner',
  'accountId',
  'contactId',
  'selfWid',
  'selfLid',
]);
const NAME_KEYS = new Set(['contactName', 'pushName', 'notifyName', 'name', 'listName']);
const CONTENT_KEYS = new Set([
  'body',
  'text',
  'transcript',
  'redacted',
  'masked',
  'maskedText',
  'maskedBody',
  'messageBody',
  'quote',
  'quotedText',
  'content',
  'reviewMessages',
  'messages',
  'newBody',
  'prevBody',
  'llmReason',
  'modelReason',
]);

/**
 * Normalize a WhatsApp JID or phone-like identifier so phone JIDs and bare
 * digits hash to the same value.
 * @param {string} raw
 * @returns {string}
 */
function normalizeIdentifier(raw) {
  const at = raw.lastIndexOf('@');
  if (at > 0) {
    const user = raw.slice(0, at);
    const domain = raw.slice(at + 1).toLowerCase();
    if (domain === 'c.us' || domain === 's.whatsapp.net') {
      const digits = user.replace(/^\+/, '').replace(/\D/g, '');
      if (digits) return digits;
    }
    return `${user.toLowerCase()}@${domain}`;
  }
  if (/^[+\d\s().-]+$/.test(raw)) {
    const digits = raw.replace(/\D/g, '');
    if (digits) return digits;
  }
  return raw.toLowerCase();
}

/**
 * Replace an identifier (JID, chatId, phone digits) with a short per-process
 * salted hash: `id#xxxxxxxx`.
 * @param {any} value
 * @returns {any}
 */
function redactId(value) {
  if (value == null || value === '') return value;
  if (typeof value !== 'string' && typeof value !== 'number') return REDACTED;
  const raw = String(value).trim();
  if (!raw) return value;
  if (HASHED_ID_RE.test(raw)) return raw;
  const digest = crypto
    .createHash('sha256')
    .update(PROCESS_SALT)
    .update('\0')
    .update(normalizeIdentifier(raw))
    .digest('hex')
    .slice(0, 8);
  return `id#${digest}`;
}

/**
 * Redact phone-like digit runs and WhatsApp JIDs embedded in free text.
 * @param {string} text
 * @returns {string}
 */
function redactText(text) {
  if (typeof text !== 'string' || !text) return text;
  return text.replace(TEXT_REDACT_RE, (match, hashed, jid, timestamp, date, phone) => {
    if (hashed) return hashed;
    if (jid) return String(redactId(jid));
    if (timestamp || date) return match;
    const masked = redactId(phone);
    return typeof masked === 'string' ? masked : REDACTED;
  });
}

/**
 * @param {any} value
 * @param {string} key
 * @param {WeakSet<object>} seen
 * @returns {any}
 */
function redactValue(value, key, seen) {
  if (value == null) return value;
  if (CONTENT_KEYS.has(key) && typeof value !== 'number' && typeof value !== 'boolean') return REDACTED;
  if (NAME_KEYS.has(key)) return REDACTED;
  if (ID_KEYS.has(key) && (typeof value === 'string' || typeof value === 'number')) {
    return redactId(value);
  }
  if (typeof value === 'string') return redactText(value);
  if (typeof value !== 'object') return value;
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => redactValue(item, key, seen));
    /** @type {Record<string, any>} */
    const out = {};
    for (const [childKey, childValue] of Object.entries(value)) {
      out[childKey] = redactValue(childValue, childKey, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/**
 * Sanitize an extra payload before it reaches stdout/stderr.
 * @param {any} extra
 * @returns {any}
 */
function redactExtra(extra) {
  if (extra == null) return extra;
  if (typeof extra === 'string') return redactText(extra);
  return redactValue(extra, '', new WeakSet());
}

function formatExtra(extra) {
  if (extra == null) return '';
  const safe = redactExtra(extra);
  if (typeof safe === 'string') return ` ${safe}`;
  try {
    return ` ${JSON.stringify(safe)}`;
  } catch {
    return ` ${String(safe)}`;
  }
}

function emit(level, message, extra) {
  const timestamp = new Date().toISOString();
  const safeMessage = redactText(String(message));
  const line = `[${timestamp}] ${LEVELS[level] || '[INFO]'} ${safeMessage}${formatExtra(extra)}`;
  if (level === 'ERROR') {
    console.error(line);
  } else if (level === 'WARN') {
    console.warn(line);
  } else {
    console.log(line);
  }
}

function scan(message, extra) {
  emit('SCAN', message, extra);
}

function warn(message, extra) {
  emit('WARN', message, extra);
}

function info(message, extra) {
  emit('INFO', message, extra);
}

function ok(message, extra) {
  emit('OK', message, extra);
}

function error(message, extra) {
  emit('ERROR', message, extra);
}

module.exports = {
  LEVELS,
  scan,
  warn,
  info,
  ok,
  error,
  redactId,
  hashId: redactId,
  redactText,
  redactValue: redactExtra,
  redactExtra,
  redact: redactExtra,
};
