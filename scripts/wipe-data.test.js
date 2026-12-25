'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  isRuntimeDataFile,
  listRuntimeFiles,
  wipeData,
  parseArgs,
  main,
} = require('./wipe-data');

const SCRIPT = path.join(__dirname, 'wipe-data.js');

function makeFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wipe-data-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const runtimeFiles = [
    'wa-bridge.db',
    'wa-bridge.db-wal',
    'wa-bridge.db-shm',
    'wa-bridge.db.corrupt.123',
    'wa-bridge-cursor.json',
    'wa-bridge-cursor.json.bak',
    'wa-bridge-cursor.inbound.json',
    'other.inbound.json.bak',
    'blocks.jsonl',
    'blocks.jsonl.bak',
    'recent-context.json',
    'recent-context.json.corrupt.42',
    'review-queue.json',
    'operator-mode.json',
    'llm-review-cooldown.json',
    'bot-contact-names.json',
    'user-restored-chats.json',
    'wa-qr.png',
    'qr.txt',
  ];
  for (const name of runtimeFiles) {
    fs.writeFileSync(path.join(dir, name), `data:${name}`);
  }
  const protectedFiles = [
    'whatsapp-bot.js',
    'package.json',
    'notes.txt',
    'data/malicious-hosts.json',
    'data/threat-feed-hosts.json',
    '.git/config',
    'models/jevlike_hf_pii_mask.pt',
    'wa-bridge/main.go',
  ];
  for (const rel of protectedFiles) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, `protected:${rel}`);
  }
  fs.mkdirSync(path.join(dir, 'review-queue.json.keepdir'));
  return { dir, runtimeFiles, protectedFiles };
}

describe('wipe-data', () => {
  it('recognises runtime data names and rejects source, config and unrelated names', () => {
    for (const name of [
      'wa-bridge.db',
      'wa-bridge.db-wal',
      'wa-bridge-cursor.json',
      'x.inbound.json',
      'blocks.jsonl',
      'blocks.jsonl.corrupt.1',
      'recent-context.json',
      'review-queue.json.bak',
      'operator-mode.json',
      'llm-review-cooldown.json',
      'bot-contact-names.json',
      'user-restored-chats.json',
      'wa-qr.png',
      'qr.txt',
    ]) {
      assert.equal(isRuntimeDataFile(name), true, name);
    }
    for (const name of [
      'whatsapp-bot.js',
      'package.json',
      '.git',
      'models',
      'malicious-hosts.json',
      'threat-feed-hosts.json',
      'notes.txt',
      'qr.js',
    ]) {
      assert.equal(isRuntimeDataFile(name), false, name);
    }
    assert.equal(isRuntimeDataFile(''), false);
  });

  it('lists only runtime files (skipping directories) and dry-runs without deleting', (t) => {
    const { dir, runtimeFiles, protectedFiles } = makeFixture(t);
    const result = wipeData({ dir });
    assert.equal(result.dryRun, true);
    assert.equal(result.confirm, false);
    assert.deepEqual(result.removed, []);
    assert.deepEqual(result.files, [...runtimeFiles].sort());
    for (const name of runtimeFiles) {
      assert.equal(fs.existsSync(path.join(dir, name)), true, name);
    }
    for (const rel of protectedFiles) {
      assert.equal(fs.existsSync(path.join(dir, rel)), true, rel);
    }
    assert.equal(fs.statSync(path.join(dir, 'review-queue.json.keepdir')).isDirectory(), true);
  });

  it('deletes only runtime files and backups with --confirm, never source/.git/models/data lists', (t) => {
    const { dir, runtimeFiles, protectedFiles } = makeFixture(t);
    const result = wipeData({ dir, confirm: true });
    assert.equal(result.dryRun, false);
    assert.equal(result.confirm, true);
    assert.deepEqual(result.removed, [...runtimeFiles].sort());
    for (const name of runtimeFiles) {
      assert.equal(fs.existsSync(path.join(dir, name)), false, name);
    }
    for (const rel of protectedFiles) {
      assert.equal(fs.existsSync(path.join(dir, rel)), true, rel);
    }
    assert.equal(fs.statSync(path.join(dir, 'review-queue.json.keepdir')).isDirectory(), true);
    assert.deepEqual(listRuntimeFiles(dir), []);
  });

  it('rejects a missing or non-directory target', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wipe-data-bad-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const missing = path.join(dir, 'nope');
    assert.throws(() => wipeData({ dir: missing }), /target data directory not found/);
    const file = path.join(dir, 'file.txt');
    fs.writeFileSync(file, 'x');
    assert.throws(() => wipeData({ dir: file }), /not a directory/);
  });

  it('parses arguments, supports --dir and positional dir, and rejects unknown or incomplete flags', () => {
    assert.deepEqual(parseArgs(['--confirm', '--dir', '/tmp/x']), {
      dir: path.resolve('/tmp/x'),
      confirm: true,
      help: false,
    });
    assert.deepEqual(parseArgs(['--dir=/tmp/y']), {
      dir: path.resolve('/tmp/y'),
      confirm: false,
      help: false,
    });
    assert.deepEqual(parseArgs(['/tmp/z', '--confirm']), {
      dir: path.resolve('/tmp/z'),
      confirm: true,
      help: false,
    });
    assert.equal(parseArgs(['-h']).help, true);
    assert.throws(() => parseArgs(['--dir']), /requires a directory path/);
    assert.throws(() => parseArgs(['--dir=']), /requires a directory path/);
    assert.throws(() => parseArgs(['--dir', '--confirm']), /requires a directory path/);
    assert.throws(() => parseArgs(['--weird']), /unknown argument/);
    assert.throws(() => parseArgs(['/tmp/a', '/tmp/b']), /unknown argument/);
  });

  it('prints help, dry-run listings, confirm output and empty-directory output', (t) => {
    const { dir } = makeFixture(t);
    const lines = [];
    const io = { log: (line) => lines.push(line) };

    assert.equal(main(['--help'], io), 0);
    assert.match(lines.at(-1), /Usage: npm run wipe-data/);

    lines.length = 0;
    assert.equal(main(['--dir', dir], io), 0);
    assert.match(lines.join('\n'), /Dry run in /);
    assert.ok(lines.some((line) => line.includes('wa-bridge.db')));
    assert.equal(fs.existsSync(path.join(dir, 'wa-bridge.db')), true);

    lines.length = 0;
    assert.equal(main(['--dir', dir, '--confirm'], io), 0);
    assert.match(lines.join('\n'), /Deleted /);
    assert.equal(fs.existsSync(path.join(dir, 'wa-bridge.db')), false);

    lines.length = 0;
    assert.equal(main(['--dir', dir], io), 0);
    assert.match(lines.join('\n'), /No local runtime data files found/);

    lines.length = 0;
    assert.equal(main(['--dir', dir, '--confirm'], io), 0);
    assert.match(lines.join('\n'), /No local runtime data files found to delete/);
  });

  it('runs as a CLI, requiring --confirm before deleting', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wipe-data-cli-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(dir, 'blocks.jsonl'), '{}\n');
    fs.writeFileSync(path.join(dir, 'whatsapp-bot.js'), 'source');

    const dry = spawnSync(process.execPath, [SCRIPT, '--dir', dir], { encoding: 'utf8' });
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /Dry run in /);
    assert.equal(fs.existsSync(path.join(dir, 'blocks.jsonl')), true);

    const wipe = spawnSync(process.execPath, [SCRIPT, '--dir', dir, '--confirm'], { encoding: 'utf8' });
    assert.equal(wipe.status, 0, wipe.stderr);
    assert.match(wipe.stdout, /Deleted 1 local runtime data file/);
    assert.equal(fs.existsSync(path.join(dir, 'blocks.jsonl')), false);
    assert.equal(fs.existsSync(path.join(dir, 'whatsapp-bot.js')), true);

    const bad = spawnSync(process.execPath, [SCRIPT, '--dir', path.join(dir, 'missing')], { encoding: 'utf8' });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /wipe-data: target data directory not found/);
  });
});
