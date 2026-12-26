'use strict';

/**
 * Single source of truth for the lib/ layer architecture.
 * Layer cost: core <- store <- clients <- pipeline <- operator.
 * Each layer may import its own layer and every layer listed before it.
 */
const LAYER_NAMES = ['core', 'store', 'clients', 'pipeline', 'operator'];

const LAYERS = Object.freeze({
  core: Object.freeze({ dir: 'lib/core', mayImport: Object.freeze(['core']) }),
  store: Object.freeze({ dir: 'lib/store', mayImport: Object.freeze(['core', 'store']) }),
  clients: Object.freeze({ dir: 'lib/clients', mayImport: Object.freeze(['core', 'store', 'clients']) }),
  pipeline: Object.freeze({ dir: 'lib/pipeline', mayImport: Object.freeze(['core', 'store', 'clients', 'pipeline']) }),
  operator: Object.freeze({ dir: 'lib/operator', mayImport: Object.freeze(['core', 'store', 'clients', 'pipeline', 'operator']) }),
});

const SQLITE_OWNER = 'lib/store/db.js';
const CHAT_API_OWNER = 'lib/clients/chat-client.js';

const EGRESS_MODULE_FILES = Object.freeze([
  'lib/clients/whatsmeow/bridge-process.js',
]);

const EGRESS_FETCH_FILES = Object.freeze([
  'lib/clients/jevlike-client.js',
  'lib/clients/chat-client.js',
  'lib/clients/caregiver-alert.js',
  'lib/clients/whatsmeow/http-client.js',
  'lib/clients/whatsmeow/sse-stream.js',
  'lib/clients/whatsmeow/index.js',
]);

const NETWORK_MODULE_NAMES = Object.freeze([
  'http',
  'https',
  'http2',
  'net',
  'tls',
  'dgram',
  'dns',
  'undici',
  'axios',
  'node-fetch',
  'ws',
]);

const ZERO_ENV_CORE_EXCEPTIONS = Object.freeze([
  'lib/core/log.js',
  'lib/core/block-policy.js',
  'lib/core/inbound-truncate.js',
]);

module.exports = {
  LAYER_NAMES,
  LAYERS,
  SQLITE_OWNER,
  CHAT_API_OWNER,
  EGRESS_MODULE_FILES,
  EGRESS_FETCH_FILES,
  NETWORK_MODULE_NAMES,
  ZERO_ENV_CORE_EXCEPTIONS,
};
