// @ts-check
'use strict';

const path = require('path');

const { WA_TRANSPORT, createWhatsmeowTransport } = require('./whatsmeow');

const SUPPORTED_TRANSPORTS = ['whatsmeow'];

function hasNonEmptyEnv(value) {
  return value != null && String(value).trim() !== '';
}

function isWaTransport(value) {
  return Boolean(value && typeof value === 'object' && value[WA_TRANSPORT] === true);
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 */
function resolveTransportName(env = process.env) {
  const raw = env && env.WA_TRANSPORT != null ? String(env.WA_TRANSPORT).trim().toLowerCase() : '';
  if (raw) return raw;
  return 'whatsmeow';
}

/** @param {{ env?: NodeJS.ProcessEnv, dbPath?: string }} [options] */
function createWhatsAppTransport({ env = process.env, dbPath = undefined } = {}) {
  const effectiveDbPath =
    dbPath ||
    (hasNonEmptyEnv(env && env.WA_BRIDGE_DB_PATH)
      ? String(env && env.WA_BRIDGE_DB_PATH).trim()
      : path.join(process.cwd(), 'wa-bridge.db'));
  const name = resolveTransportName(env);
  if (name === 'whatsmeow') {
    return createWhatsmeowTransport({ env, dbPath: effectiveDbPath });
  }
  throw new Error(
    `Unsupported WA_TRANSPORT "${name}" (supported: ${SUPPORTED_TRANSPORTS.join(', ')})`,
  );
}

module.exports = {
  WA_TRANSPORT,
  SUPPORTED_TRANSPORTS,
  isWaTransport,
  resolveTransportName,
  createWhatsAppTransport,
  createWhatsmeowTransport,
};
