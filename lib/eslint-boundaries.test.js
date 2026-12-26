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

describe('ESLint architectural boundaries', () => {
  /** @type {ESLint} */
  let eslint;

  before(() => {
    eslint = new ESLint({ overrideConfigFile: eslintConfig });
  });

  it('forbids requiring fs in a pure domain module', async () => {
    const result = await lintAt('lib/filters.js', "require('fs');\n", eslint);
    assert.ok(ruleIds(result).includes('no-restricted-syntax'));
  });

  it('forbids reading process.env in a zero-env pure module', async () => {
    const result = await lintAt('lib/url-extract.js', 'const x = process.env.HOME;\nvoid x;\n', eslint);
    assert.ok(ruleIds(result).includes('no-restricted-properties'));
  });

  it('forbids calling fetch outside egress clients', async () => {
    const result = await lintAt('lib/handle-incoming.js', 'async function go() { await fetch("https://example.com"); }\nvoid go;\n', eslint);
    assert.ok(ruleIds(result).includes('no-restricted-syntax'));
  });

  it('forbids node:sqlite outside lib/store and allows it inside lib/store', async () => {
    const denied = await lintAt('lib/handle-incoming.js', "require('node:sqlite');\n", eslint);
    assert.ok(ruleIds(denied).includes('no-restricted-syntax'));
    const allowed = await lintAt('lib/store/db.js', "require('node:sqlite');\n", eslint);
    assert.deepEqual(allowed[0].messages, []);
  });

  it('forbids requiring test stubs in production code', async () => {
    const result = await lintAt('lib/handle-incoming.js', "require('../../stub-jevlike');\n", eslint);
    assert.ok(ruleIds(result).includes('no-restricted-syntax'));
  });

  it('forbids requiring the state store from pure domain modules', async () => {
    const result = await lintAt('lib/filters.js', "require('./store/db');\n", eslint);
    assert.ok(ruleIds(result).includes('no-restricted-syntax'));
  });

  it('forbids requiring http outside whatsmeow and allows it in whatsmeow', async () => {
    const denied = await lintAt('lib/handle-incoming.js', "require('http');\n", eslint);
    assert.ok(ruleIds(denied).includes('no-restricted-syntax'));
    const allowed = await lintAt('lib/wa-transport/whatsmeow.js', "require('http');\n", eslint);
    assert.deepEqual(allowed[0].messages, []);
  });

  it('forbids a bare catch block without a comment', async () => {
    const result = await lintAt(
      'lib/handle-incoming.js',
      "try { JSON.parse('x'); } catch {}\n",
      eslint,
    );
    assert.ok(ruleIds(result).includes('no-empty'));
  });
});
