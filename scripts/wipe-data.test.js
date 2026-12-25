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
    'qr.html',
    'qr.svg',
    'wa-qr.html',
    'pairing.qr.svg',
    'qr.html.tmp',
  ];
  for (const name of runtimeFiles) {
    fs.writeFileSync(path.join(dir, name), `data:${name}`);
  }
  const protectedFiles = [
    'whatsapp-bot.js',
    'package.json',
    'notes.txt',
    'index.html',
    'logo.svg',
    '.env',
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
      'qr.html',
      'qr.svg',
      'wa-qr.html',
      'whatsapp-qr.svg',
      'pairing.qr.svg',
      'CUSTOM.QR.SVG',
      'qr.html.tmp',
      'pairing.qr.svg.tmp',
    ]) {
      assert.equal(isRuntimeDataFile(name), true, name);
    }
    for (const name of [
      'whatsapp-bot.js',
      'package.json',
      '.git',
      'models',
      '.env',
      'malicious-hosts.json',
      'threat-feed-hosts.json',
      'notes.txt',
      'index.html',
      'logo.svg',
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

  it('lists QR pairing pages in dry-run and deletes them with --confirm without touching unrelated HTML/SVG', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wipe-data-qr-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const qrFiles = ['qr.html', 'qr.svg', 'wa-qr.html', 'pairing.qr.svg', 'qr.html.tmp'];
    const protectedFiles = [
      'index.html',
      'logo.svg',
      '.env',
      'models/jevlike_hf_pii_mask.pt',
      'data/malicious-hosts.json',
      'data/threat-feed-hosts.json',
    ];
    for (const name of qrFiles) fs.writeFileSync(path.join(dir, name), `qr:${name}`);
    for (const rel of protectedFiles) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, `protected:${rel}`);
    }

    const dry = wipeData({ dir, env: {} });
    assert.equal(dry.dryRun, true);
    assert.deepEqual(dry.removed, []);
    assert.deepEqual(dry.files, [...qrFiles].sort());
    for (const name of qrFiles) assert.equal(fs.existsSync(path.join(dir, name)), true, name);

    const wiped = wipeData({ dir, confirm: true, env: {} });
    assert.deepEqual(wiped.removed, [...qrFiles].sort());
    for (const name of qrFiles) assert.equal(fs.existsSync(path.join(dir, name)), false, name);
    for (const rel of protectedFiles) assert.equal(fs.existsSync(path.join(dir, rel)), true, rel);
  });

  it('removes configured WA_QR_OUT_PATH pages inside the target directory only', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wipe-data-custom-qr-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'wipe-data-custom-qr-outside-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
    const custom = path.join(dir, 'pairing-page.html');
    const nested = path.join(dir, 'nested', 'custom-page.svg');
    const relative = path.join(dir, 'relative-page.html');
    const index = path.join(dir, 'index.html');
    const logo = path.join(dir, 'logo.svg');
    const outsideFile = path.join(outside, 'pairing-page.html');
    for (const file of [custom, nested, relative, index, logo, outsideFile]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'page');
    }

    assert.deepEqual(wipeData({ dir, env: { WA_QR_OUT_PATH: custom } }).files, ['pairing-page.html']);
    assert.deepEqual(wipeData({ dir, env: { WA_QR_OUT_PATH: nested } }).files, [path.join('nested', 'custom-page.svg')]);
    assert.deepEqual(wipeData({ dir, env: { WA_QR_OUT_PATH: 'relative-page.html' } }).files, ['relative-page.html']);
    assert.deepEqual(wipeData({ dir, env: { WA_QR_OUT_PATH: outsideFile } }).files, []);
    assert.deepEqual(wipeData({ dir, env: { WA_QR_OUT_PATH: index } }).files, []);
    assert.deepEqual(wipeData({ dir, env: { WA_QR_OUT_PATH: logo } }).files, []);

    const wiped = wipeData({ dir, confirm: true, env: { WA_QR_OUT_PATH: custom } });
    assert.deepEqual(wiped.removed, ['pairing-page.html']);
    assert.equal(fs.existsSync(custom), false);
    assert.equal(fs.existsSync(index), true);
    assert.equal(fs.existsSync(logo), true);
    assert.equal(fs.existsSync(outsideFile), true);
  });

  it('lists and deletes nested image-hash-inbox candidate and tmp files, pruning empty subdirectories', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wipe-data-inbox-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const inbox = path.join(dir, 'image-hash-inbox');
    const acct1 = path.join(inbox, 'acct-1');
    const acct2 = path.join(inbox, 'acct-2');
    fs.mkdirSync(acct1, { recursive: true });
    fs.mkdirSync(acct2, { recursive: true });
    const sha1 = 'a'.repeat(64);
    const sha2 = 'b'.repeat(64);
    const candidate1 = path.join(acct1, `${sha1}.candidate.json`);
    const tmp1 = path.join(acct1, '.1234-5678.tmp');
    const keep1 = path.join(acct1, 'keep.txt');
    const candidate2 = path.join(acct2, `${sha2}.candidate.json`);
    fs.writeFileSync(candidate1, '{}');
    fs.writeFileSync(tmp1, 'tmp');
    fs.writeFileSync(keep1, 'keep');
    fs.writeFileSync(candidate2, '{}');
    const expected = [
      path.join('image-hash-inbox', 'acct-1', `${sha1}.candidate.json`),
      path.join('image-hash-inbox', 'acct-1', '.1234-5678.tmp'),
      path.join('image-hash-inbox', 'acct-2', `${sha2}.candidate.json`),
    ].sort();

    const dry = wipeData({ dir, env: {} });
    assert.equal(dry.dryRun, true);
    assert.deepEqual(dry.files, expected);
    assert.deepEqual(dry.removed, []);
    for (const file of [candidate1, tmp1, keep1, candidate2]) {
      assert.equal(fs.existsSync(file), true, file);
    }

    const wiped = wipeData({ dir, confirm: true, env: {} });
    assert.deepEqual(wiped.removed, expected);
    assert.equal(fs.existsSync(candidate1), false);
    assert.equal(fs.existsSync(tmp1), false);
    assert.equal(fs.existsSync(candidate2), false);
    assert.equal(fs.existsSync(keep1), true);
    assert.equal(fs.existsSync(acct2), false);
    assert.equal(fs.statSync(acct1).isDirectory(), true);
    assert.equal(fs.statSync(inbox).isDirectory(), true);
  });

  it('preserves an already-empty image-hash-inbox root and tolerates EBUSY during confirm pruning', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wipe-data-inbox-root-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const inbox = path.join(dir, 'image-hash-inbox');
    fs.mkdirSync(inbox);

    const empty = wipeData({ dir, confirm: true, env: {} });
    assert.deepEqual(empty.removed, []);
    assert.equal(fs.statSync(inbox).isDirectory(), true);

    const acct = path.join(inbox, 'acct');
    fs.mkdirSync(acct);
    const sha = 'e'.repeat(64);
    const candidate = path.join(acct, `${sha}.candidate.json`);
    fs.writeFileSync(candidate, '{}');
    const lines = [];
    const originalRmdirSync = fs.rmdirSync;
    fs.rmdirSync = () => {
      const err = new Error('busy');
      err.code = 'EBUSY';
      throw err;
    };
    try {
      assert.equal(main(['--dir', dir, '--confirm'], { log: (line) => lines.push(line) }), 0);
    } finally {
      fs.rmdirSync = originalRmdirSync;
    }
    assert.equal(fs.existsSync(candidate), false);
    assert.match(lines.join('\n'), /Deleted 1 local runtime data file/);
    assert.equal(fs.existsSync(acct), true);
    assert.equal(fs.statSync(inbox).isDirectory(), true);
  });

  it('uses configured IMAGE_HASH_INBOX only when it resolves strictly inside the target directory', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wipe-data-custom-inbox-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'wipe-data-outside-inbox-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
    const sha = 'c'.repeat(64);
    const customInbox = path.join(dir, 'custom-inbox');
    fs.mkdirSync(path.join(customInbox, 'acct'), { recursive: true });
    const customCandidate = path.join(customInbox, 'acct', `${sha}.candidate.json`);
    fs.writeFileSync(customCandidate, '{}');
    const topLevelCandidate = path.join(dir, `${sha}.candidate.json`);
    fs.writeFileSync(topLevelCandidate, '{}');
    const outsideInbox = path.join(outside, 'image-hash-inbox');
    fs.mkdirSync(path.join(outsideInbox, 'acct'), { recursive: true });
    const outsideCandidate = path.join(outsideInbox, 'acct', `${sha}.candidate.json`);
    fs.writeFileSync(outsideCandidate, '{}');
    const expected = path.join('custom-inbox', 'acct', `${sha}.candidate.json`);

    assert.deepEqual(wipeData({ dir, env: { IMAGE_HASH_INBOX: dir } }).files, []);
    assert.deepEqual(wipeData({ dir, env: { IMAGE_HASH_INBOX: outsideInbox } }).files, []);
    const dry = wipeData({ dir, env: { IMAGE_HASH_INBOX: customInbox } });
    assert.deepEqual(dry.files, [expected]);
    assert.equal(fs.existsSync(customCandidate), true);

    const wiped = wipeData({ dir, confirm: true, env: { IMAGE_HASH_INBOX: customInbox } });
    assert.deepEqual(wiped.removed, [expected]);
    assert.equal(fs.existsSync(customCandidate), false);
    assert.equal(fs.existsSync(path.join(customInbox, 'acct')), false);
    assert.equal(fs.statSync(customInbox).isDirectory(), true);
    assert.equal(fs.existsSync(topLevelCandidate), true);
    assert.equal(fs.existsSync(outsideCandidate), true);
  });

  it('never follows symlinks inside image-hash-inbox', { skip: process.platform === 'win32' }, (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wipe-data-inbox-symlink-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'wipe-data-inbox-target-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
    const inbox = path.join(dir, 'image-hash-inbox');
    fs.mkdirSync(inbox, { recursive: true });
    const sha = 'd'.repeat(64);
    const outsideCandidate = path.join(outside, `${sha}.candidate.json`);
    fs.writeFileSync(outsideCandidate, '{}');
    fs.symlinkSync(outside, path.join(inbox, 'linked-outside'), 'dir');
    fs.symlinkSync(outsideCandidate, path.join(inbox, `${sha}.candidate.json`));

    const dry = wipeData({ dir, env: {} });
    assert.deepEqual(dry.files, []);
    assert.equal(fs.existsSync(outsideCandidate), true);

    const wiped = wipeData({ dir, confirm: true, env: {} });
    assert.deepEqual(wiped.removed, []);
    assert.equal(fs.existsSync(outsideCandidate), true);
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
