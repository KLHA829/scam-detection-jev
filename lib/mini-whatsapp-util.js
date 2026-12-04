// @ts-check
'use strict';

/** Loopback, JID, and JSON-over-HTTP helpers for the Mini-WhatsApp bridge. */

const crypto = require('node:crypto');
const net = require('node:net');

const MAX_BODY_BYTES = 1 << 20;
const MAX_REPLAY_EVENTS = 500;
const MAX_ACTIONS = 500;
const MAX_MESSAGES_PER_CHAT = 400;

function normalizeBindHost(host = '127.0.0.1') {
  return String(host || '127.0.0.1')
    .trim()
    .replace(/^\[|\]$/g, '');
}

function isLoopbackHost(host) {
  const clean = normalizeBindHost(host).toLowerCase();
  if (!clean) return false;
  if (clean === 'localhost' || clean === '::1') return true;
  return net.isIPv4(clean) && clean.startsWith('127.');
}

function assertLoopbackHost(host) {
  const normalized = normalizeBindHost(host);
  if (!isLoopbackHost(normalized)) {
    throw new Error(`Mini-WhatsApp must bind to a loopback address (got ${host})`);
  }
  return normalized;
}

function digitsOnly(value) {
  const m = String(value || '').replace(/\D+/g, '');
  return m || '';
}

function canonicalizeJid(raw) {
  const input = String(raw || '').trim();
  if (!input) return '';
  if (!input.includes('@')) {
    const digits = digitsOnly(input);
    return digits ? `${digits}@c.us` : '';
  }
  const at = input.indexOf('@');
  const rawUser = input.slice(0, at);
  const server = input.slice(at + 1).toLowerCase();
  const user = rawUser.includes(':') ? rawUser.split(':')[0] : rawUser;
  if (!user) return '';
  if (server === 's.whatsapp.net' || server === 'c.us') {
    return `${user}@c.us`;
  }
  if (server === 'lid' || server === 'g.us' || server === 'newsletter') {
    return `${user}@${server}`;
  }
  return `${user}@${server}`;
}

function isGroupJid(jid) {
  return /@g\.us$/i.test(jid);
}

function isChannelJid(jid) {
  return /@newsletter$/i.test(jid);
}

function isLidJid(jid) {
  return /@lid$/i.test(jid);
}

function writeJson(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('request body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('invalid json'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function constantTimeTokenMatch(headerValue, expectedToken) {
  if (!expectedToken) return false;
  const auth = String(headerValue || '');
  if (!auth.startsWith('Bearer ')) return false;
  const got = Buffer.from(auth.slice('Bearer '.length), 'utf8');
  const expected = Buffer.from(expectedToken, 'utf8');
  if (got.length !== expected.length) return false;
  return crypto.timingSafeEqual(got, expected);
}

module.exports = {
  MAX_BODY_BYTES,
  MAX_REPLAY_EVENTS,
  MAX_ACTIONS,
  MAX_MESSAGES_PER_CHAT,
  normalizeBindHost,
  isLoopbackHost,
  assertLoopbackHost,
  digitsOnly,
  canonicalizeJid,
  isGroupJid,
  isChannelJid,
  isLidJid,
  writeJson,
  readJsonBody,
  constantTimeTokenMatch,
};
