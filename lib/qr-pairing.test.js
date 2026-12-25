'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { renderQrDocument, writeQrFile, removeQrFile } = require('./qr-pairing');

const PAYLOAD = '2@pairing-payload-should-never-appear,secret-token';

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function leftoverTemps(dir) {
  return fs.readdirSync(dir).filter((name) => name.endsWith('.tmp'));
}

describe('qr-pairing HTML document', () => {
  it('renders a self-contained page with auto-refresh meta and bilingual guidance', () => {
    const html = renderQrDocument(PAYLOAD);
    assert.match(html, /<meta http-equiv="refresh" content="5">/);
    assert.match(html, /<svg /);
    assert.doesNotMatch(html, /<script|<link/i);
    assert.doesNotMatch(html, /https?:\/\//);
    assert.doesNotMatch(html, /pairing-payload-should-never-appear|secret-token/);
    assert.match(html, /二維碼會自動更新/);
    assert.match(html, /掃描完成後可以關閉呢頁/);
    assert.match(html, /20 秒/);
    assert.match(html, /This page refreshes automatically/);
    assert.match(html, /you can close it once linked/);
  });

  it('uses a validated positive integer refresh interval and omits the meta only for 0', () => {
    assert.match(renderQrDocument(PAYLOAD, { refreshSeconds: 15 }), /content="15"/);
    assert.doesNotMatch(renderQrDocument(PAYLOAD, { refreshSeconds: 0 }), /http-equiv="refresh"/);
    for (const invalid of [-1, 1.5, 'abc', null]) {
      assert.match(
        renderQrDocument(PAYLOAD, { refreshSeconds: invalid }),
        /<meta http-equiv="refresh" content="5">/,
      );
    }
  });

  it('keeps SVG-only output as clean XML without HTML or meta tags', () => {
    const svg = renderQrDocument(PAYLOAD, { svgOnly: true });
    assert.match(svg, /^<\?xml version="1\.0" encoding="UTF-8"\?>\n<svg /);
    assert.match(svg, /<svg [^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
    assert.doesNotMatch(svg, /<html|<head|<body|<meta|<script|<link/i);
    assert.doesNotMatch(svg, /http-equiv="refresh"/i);
    assert.doesNotMatch(svg, /pairing-payload-should-never-appear|secret-token/);
  });
});

describe('qr-pairing file writes', () => {
  it('writes atomically with private permissions and leaves no temp files behind', (t) => {
    const dir = tempDir(t, 'qr-pairing-atomic-');
    const outPath = path.join(dir, 'nested', 'qr.html');
    writeQrFile(PAYLOAD, outPath);
    const first = fs.readFileSync(outPath, 'utf8');
    assert.match(first, /<meta http-equiv="refresh" content="5">/);
    assert.doesNotMatch(first, /pairing-payload-should-never-appear|secret-token/);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(outPath).mode & 0o777, 0o600);
    }
    assert.deepEqual(leftoverTemps(path.dirname(outPath)), []);
  });

  it('overwrites an existing file cleanly and reapplies 0600 permissions', (t) => {
    const dir = tempDir(t, 'qr-pairing-overwrite-');
    const outPath = path.join(dir, 'qr.html');
    fs.writeFileSync(outPath, 'old contents');
    if (process.platform !== 'win32') fs.chmodSync(outPath, 0o644);
    writeQrFile(PAYLOAD, outPath);
    const html = fs.readFileSync(outPath, 'utf8');
    assert.notEqual(html, 'old contents');
    assert.match(html, /<!doctype html>/);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(outPath).mode & 0o777, 0o600);
    }
    assert.deepEqual(leftoverTemps(dir), []);
  });

  it('cleans up temp files and preserves the existing target when rename fails', (t) => {
    const dir = tempDir(t, 'qr-pairing-rename-fail-');
    const outPath = path.join(dir, 'qr.html');
    fs.writeFileSync(outPath, 'previous page');
    t.mock.method(fs, 'renameSync', () => {
      const err = new Error('EIO');
      err.code = 'EIO';
      throw err;
    });
    assert.throws(() => writeQrFile(PAYLOAD, outPath), /EIO/);
    assert.equal(fs.readFileSync(outPath, 'utf8'), 'previous page');
    assert.deepEqual(leftoverTemps(dir), []);
  });

  it('cleans up temp files when writing fails', (t) => {
    const dir = tempDir(t, 'qr-pairing-write-fail-');
    const outPath = path.join(dir, 'qr.html');
    t.mock.method(fs, 'writeFileSync', () => {
      const err = new Error('ENOSPC');
      err.code = 'ENOSPC';
      throw err;
    });
    assert.throws(() => writeQrFile(PAYLOAD, outPath), /ENOSPC/);
    assert.equal(fs.existsSync(outPath), false);
    assert.deepEqual(leftoverTemps(dir), []);
  });

  it('writes SVG mode when the target ends in .svg', (t) => {
    const dir = tempDir(t, 'qr-pairing-svg-file-');
    const outPath = path.join(dir, 'qr.svg');
    writeQrFile(PAYLOAD, outPath);
    const svg = fs.readFileSync(outPath, 'utf8');
    assert.match(svg, /^<\?xml /);
    assert.doesNotMatch(svg, /<html|<meta/i);
    assert.deepEqual(leftoverTemps(dir), []);
  });

  it('rejects an empty output path', () => {
    assert.throws(() => writeQrFile(PAYLOAD, ''), /WA_QR_OUT_PATH is empty/);
    assert.throws(() => writeQrFile(PAYLOAD, '   '), /WA_QR_OUT_PATH is empty/);
  });
});

describe('qr-pairing removal', () => {
  it('removes the target and is a no-op on empty or missing paths', (t) => {
    const dir = tempDir(t, 'qr-pairing-remove-');
    const outPath = path.join(dir, 'qr.html');
    writeQrFile(PAYLOAD, outPath);
    removeQrFile(outPath);
    assert.equal(fs.existsSync(outPath), false);
    assert.doesNotThrow(() => removeQrFile(outPath));
    assert.doesNotThrow(() => removeQrFile(''));
    assert.doesNotThrow(() => removeQrFile('   '));
    assert.doesNotThrow(() => removeQrFile(undefined));
  });
});
