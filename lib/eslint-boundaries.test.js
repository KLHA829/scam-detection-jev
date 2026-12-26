'use strict';

const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { ESLint } = require('eslint');

const ROOT = path.join(__dirname, '..');
const eslintConfig = path.join(ROOT, 'eslint.config.js');

/** @param {string} file */
function lintAt(file, code, eslint) {
  return eslint.lintText(code, { filePath: path.join(ROOT, file) });
}

function ruleIds(result) {
  return result[0].messages.map((message) => message.ruleId);
}

function assertBlocked(result, label) {
  assert.ok(
    ruleIds(result).includes('no-restricted-syntax'),
    `${label} should be blocked by no-restricted-syntax`,
  );
}

function assertAllowed(result, label) {
  assert.deepEqual(result[0].messages, [], `${label} should be allowed`);
}

describe('ESLint architectural boundaries', () => {
  /** @type {ESLint} */
  let eslint;

  before(() => {
    eslint = new ESLint({ overrideConfigFile: eslintConfig });
  });

  it('core may only import core, node:crypto, node:url, and psl', async () => {
    assertBlocked(
      await lintAt('lib/core/filters.js', "require('fs');\n", eslint),
      'fs in core',
    );
    assertBlocked(
      await lintAt('lib/core/filters.js', "require('fs/promises');\n", eslint),
      'fs/promises in core',
    );
    assertBlocked(
      await lintAt('lib/core/filters.js', "require('../store/db');\n", eslint),
      'core -> store import',
    );
    assertBlocked(
      await lintAt('lib/core/filters.js', "require('../clients/jevlike-client');\n", eslint),
      'core -> clients import',
    );
    assertBlocked(
      await lintAt('lib/core/filters.js', "require('../pipeline/handle-incoming');\n", eslint),
      'core -> pipeline import',
    );
    assertBlocked(
      await lintAt('lib/core/filters.js', "require('../operator/self-chat');\n", eslint),
      'core -> operator import',
    );
    assertBlocked(
      await lintAt('lib/core/filters.js', "require('dotenv');\n", eslint),
      'third-party import in core',
    );
    assertAllowed(
      await lintAt('lib/core/pii-xxx.js', "require('psl');\n", eslint),
      'psl in core',
    );
    assertAllowed(
      await lintAt('lib/core/log.js', "require('node:crypto');\n", eslint),
      'node:crypto in core',
    );
  });

  it('core blocks process.env except explicit config readers', async () => {
    const result = await lintAt(
      'lib/core/url-extract.js',
      'const x = process.env.HOME;\nvoid x;\n',
      eslint,
    );
    assert.ok(ruleIds(result).includes('no-restricted-properties'));
    assertAllowed(
      await lintAt('lib/core/log.js', 'const x = process.env.LOG_LEVEL;\nvoid x;\n', eslint),
      'process.env in lib/core/log.js',
    );
    assertAllowed(
      await lintAt('lib/core/block-policy.js', "const x = process.env.LLM_REVIEW_ENABLED;\nvoid x;\n", eslint),
      'process.env in lib/core/block-policy.js',
    );
    assertAllowed(
      await lintAt('lib/core/inbound-truncate.js', 'const x = process.env.INBOUND_MESSAGE_MAX_CHARS;\nvoid x;\n', eslint),
      'process.env in lib/core/inbound-truncate.js',
    );
  });

  it('store may not import clients, pipeline, or operator and only db.js may require sqlite', async () => {
    assertBlocked(
      await lintAt('lib/store/account.js', "require('../clients/jevlike-client');\n", eslint),
      'store -> clients import',
    );
    assertBlocked(
      await lintAt('lib/store/account.js', "require('../pipeline/handle-incoming');\n", eslint),
      'store -> pipeline import',
    );
    assertBlocked(
      await lintAt('lib/store/account.js', "require('../operator/self-chat');\n", eslint),
      'store -> operator import',
    );
    assertBlocked(
      await lintAt('lib/store/account.js', "require('node:sqlite');\n", eslint),
      'node:sqlite in store/account.js',
    );
    assertBlocked(
      await lintAt('lib/operator/self-chat.js', "require('node:sqlite');\n", eslint),
      'node:sqlite outside store/db.js',
    );
    assertAllowed(
      await lintAt('lib/store/db.js', "require('node:sqlite');\n", eslint),
      'node:sqlite in lib/store/db.js',
    );
  });

  it('clients may not import pipeline or operator, and pipeline may not import operator', async () => {
    assertBlocked(
      await lintAt('lib/clients/jevlike-client.js', "require('../pipeline/handle-incoming');\n", eslint),
      'clients -> pipeline import',
    );
    assertBlocked(
      await lintAt('lib/clients/jevlike-client.js', "require('../operator/self-chat');\n", eslint),
      'clients -> operator import',
    );
    assertBlocked(
      await lintAt('lib/pipeline/handle-incoming.js', "require('../operator/self-chat');\n", eslint),
      'pipeline -> operator import',
    );
  });

  it('forbids fetch, fetchImpl, and network constructors outside EGRESS_FETCH_FILES', async () => {
    assertBlocked(
      await lintAt('lib/pipeline/handle-incoming.js', 'async function go() { await fetch("https://example.com"); }\nvoid go;\n', eslint),
      'fetch in pipeline',
    );
    assertBlocked(
      await lintAt('lib/operator/self-chat.js', 'const fetchImpl = () => {};\nvoid fetchImpl;\n', eslint),
      'fetchImpl in operator',
    );
    assertBlocked(
      await lintAt('lib/operator/self-chat.js', 'const es = new EventSource("/x");\nvoid es;\n', eslint),
      'EventSource in operator',
    );
    assertBlocked(
      await lintAt('lib/store/account.js', 'const ws = new WebSocket("ws://x");\nvoid ws;\n', eslint),
      'WebSocket in store',
    );
    assertAllowed(
      await lintAt('lib/clients/chat-client.js', 'async function go() { await fetch("https://example.com"); }\nvoid go;\n', eslint),
      'fetch in chat-client',
    );
  });

  it('allows network modules only in EGRESS_MODULE_FILES', async () => {
    assertBlocked(
      await lintAt('lib/pipeline/handle-incoming.js', "require('http');\n", eslint),
      'http in pipeline',
    );
    assertBlocked(
      await lintAt('lib/operator/self-chat.js', "require('net');\n", eslint),
      'net in operator',
    );
    assertAllowed(
      await lintAt('lib/clients/whatsmeow/bridge-process.js', "require('http');\n", eslint),
      'http in bridge-process',
    );
  });

  it('forbids requiring test stubs in production code', async () => {
    const result = await lintAt('lib/pipeline/handle-incoming.js', "require('../../stub-jevlike');\n", eslint);
    assert.ok(ruleIds(result).includes('no-restricted-syntax'));
  });

  it('forbids a bare catch block without a comment', async () => {
    const result = await lintAt(
      'lib/pipeline/handle-incoming.js',
      "try { JSON.parse('x'); } catch {}\n",
      eslint,
    );
    assert.ok(ruleIds(result).includes('no-empty'));
  });
});
