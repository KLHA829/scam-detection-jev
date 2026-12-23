'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { readJsonFile } = require('./json-store');

async function captureConsole(fn) {
  const lines = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  console.log = (...args) => lines.push(args.join(' '));
  console.warn = (...args) => lines.push(args.join(' '));
  console.error = (...args) => lines.push(args.join(' '));
  try {
    await fn();
  } finally {
    console.log = orig.log;
    console.warn = orig.warn;
    console.error = orig.error;
  }
  return lines;
}

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'json-store-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('json-store corrupt JSON logging', () => {
  it('keeps malformed JSON contents out of logs when Node includes a source excerpt', async (t) => {
    const dir = makeTempDir(t);
    const filePath = path.join(dir, 'recent-context.json');
    fs.writeFileSync(filePath, '{"contact":"陳大文", bad}');

    const originalParse = JSON.parse;
    JSON.parse = () => {
      throw new SyntaxError(
        'Unexpected token \'b\', ..."contact":"陳大文", bad"... is not valid JSON',
      );
    };
    let result;
    let lines;
    try {
      lines = await captureConsole(() => {
        result = readJsonFile(filePath);
      });
    } finally {
      JSON.parse = originalParse;
    }

    assert.equal(result.ok, false);
    assert.equal(result.corrupt, true);
    const all = lines.join('\n');
    assert.match(all, /corrupt json file/);
    assert.match(all, /invalid JSON/);
    assert.doesNotMatch(all, /陳大文/);
    assert.doesNotMatch(all, /bad/);
  });

  it('logs only numeric location info and never excerpts for malformed JSON files', async (t) => {
    const dir = makeTempDir(t);
    const filePath = path.join(dir, 'bot-contact-names.json');
    fs.writeFileSync(filePath, '{"85261234567":"陳大文",');

    const originalParse = JSON.parse;
    JSON.parse = () => {
      throw new SyntaxError(
        'Expected double-quoted property name in JSON at position 15 (line 1 column 16) ..."陳大文"',
      );
    };
    let result;
    let lines;
    try {
      lines = await captureConsole(() => {
        result = readJsonFile(filePath);
      });
    } finally {
      JSON.parse = originalParse;
    }

    assert.equal(result.ok, false);
    assert.equal(result.corrupt, true);
    const all = lines.join('\n');
    assert.match(all, /corrupt json file/);
    assert.match(all, /invalid JSON at position 15 \(line 1 column 16\)/);
    assert.doesNotMatch(all, /陳大文/);
    assert.doesNotMatch(all, /85261234567/);
  });
});
