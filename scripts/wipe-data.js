#!/usr/bin/env node
// @ts-check
'use strict';

/**
 * Safe local runtime/PII wipe CLI.
 *
 * Dry-run by default: lists recognized runtime data files and deletes nothing.
 * Pass --confirm to remove them. Only allowlisted runtime files (and their
 * backups), QR pairing pages, and image-hash-inbox candidates inside the target
 * data directory are touched; source code, .git/, models/, .env, and
 * data/malicious-hosts.json / data/threat-feed-hosts.json are never touched.
 */

const fs = require('fs');
const path = require('path');

const RUNTIME_PREFIXES = [
  'wa-bridge.db',
  'wa-bridge-cursor.json',
  'blocks.jsonl',
  'recent-context.json',
  'review-queue.json',
  'operator-mode.json',
  'llm-review-cooldown.json',
  'bot-contact-names.json',
  'user-restored-chats.json',
];

const QR_FILE_PATTERN = /^(?:(?:wa-|wa-bridge-|whatsapp-)?qr\.(?:png|txt|html|svg)|[a-z0-9._-]+\.qr\.svg)(?:\.tmp)?$/i;
const CANDIDATE_SUFFIX = '.candidate.json';
const PROTECTED_DATA_FILES = new Set([
  path.join('data', 'malicious-hosts.json'),
  path.join('data', 'threat-feed-hosts.json'),
]);
const PROTECTED_BASENAMES = new Set(['.env', 'index.html', 'logo.svg']);

/**
 * @param {string} name
 * @returns {boolean}
 */
function isRuntimeDataFile(name) {
  if (!name || typeof name !== 'string') return false;
  if (RUNTIME_PREFIXES.some((prefix) => name === prefix || name.startsWith(prefix))) return true;
  if (name.includes('.inbound.json')) return true;
  if (QR_FILE_PATTERN.test(name)) return true;
  return false;
}

/**
 * @param {string} name
 * @returns {boolean}
 */
function isInboxCandidateFile(name) {
  if (!name || typeof name !== 'string') return false;
  const lower = name.toLowerCase();
  if (lower.length > CANDIDATE_SUFFIX.length && lower.endsWith(CANDIDATE_SUFFIX)) return true;
  if (lower.length > '.tmp'.length && lower.endsWith('.tmp')) return true;
  return false;
}

/**
 * @param {string} parent
 * @param {string} child
 * @returns {boolean}
 */
function isStrictlyInside(parent, child) {
  const rel = path.relative(parent, child);
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * @param {string} root
 * @param {string} target
 * @param {{ includeFinal?: boolean }} [options]
 * @returns {boolean}
 */
function pathHasSymlink(root, target, { includeFinal = false } = {}) {
  if (!isStrictlyInside(root, target)) return true;
  const parts = path.relative(root, target).split(path.sep).filter(Boolean);
  let current = root;
  for (let i = 0; i < parts.length; i += 1) {
    current = path.join(current, parts[i]);
    if (i === parts.length - 1 && !includeFinal) continue;
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch (err) {
      if (err && err.code === 'ENOENT') return false;
      throw err;
    }
    if (stat.isSymbolicLink()) return true;
  }
  return false;
}

/**
 * @param {string} resolvedDir
 * @param {string} target
 * @returns {boolean}
 */
function isProtectedRelativePath(resolvedDir, target) {
  const rel = path.relative(resolvedDir, target);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return true;
  const parts = rel.split(path.sep);
  if (parts.some((part) => part === '.git' || part === 'models')) return true;
  if (PROTECTED_DATA_FILES.has(rel)) return true;
  const base = parts[parts.length - 1];
  if (PROTECTED_BASENAMES.has(base) || base.startsWith('.env.')) return true;
  return false;
}

/**
 * @param {string} resolvedDir
 * @param {string | undefined} rawPath
 * @returns {string[]}
 */
function resolveConfiguredQrFiles(resolvedDir, rawPath) {
  const value = String(rawPath || '').trim();
  if (!value) return [];
  const candidates = [path.resolve(value)];
  if (!path.isAbsolute(value)) {
    const underDir = path.resolve(resolvedDir, value);
    if (underDir !== candidates[0]) candidates.push(underDir);
  }
  const results = [];
  for (const candidate of candidates) {
    if (!isStrictlyInside(resolvedDir, candidate)) continue;
    if (pathHasSymlink(resolvedDir, candidate)) continue;
    if (isProtectedRelativePath(resolvedDir, candidate)) continue;
    const base = path.basename(candidate);
    if (!QR_FILE_PATTERN.test(base) && !/\.(?:html?|svg|png|txt)(?:\.tmp)?$/i.test(base)) continue;
    let stat;
    try {
      stat = fs.lstatSync(candidate);
    } catch (err) {
      if (err && err.code === 'ENOENT') continue;
      throw err;
    }
    if (!stat.isFile() && !stat.isSymbolicLink()) continue;
    results.push(path.relative(resolvedDir, candidate));
  }
  return results;
}

/**
 * @param {string} resolvedDir
 * @param {NodeJS.ProcessEnv | undefined} env
 * @returns {string[]}
 */
function resolveInboxDirs(resolvedDir, env) {
  const dirs = new Set();
  /** @param {string} candidate */
  const addIfDir = (candidate) => {
    if (!isStrictlyInside(resolvedDir, candidate)) return;
    if (pathHasSymlink(resolvedDir, candidate, { includeFinal: true })) return;
    if (isProtectedRelativePath(resolvedDir, candidate)) return;
    let stat;
    try {
      stat = fs.lstatSync(candidate);
    } catch (err) {
      if (err && err.code === 'ENOENT') return;
      throw err;
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) return;
    dirs.add(candidate);
  };
  addIfDir(path.join(resolvedDir, 'image-hash-inbox'));
  const raw = String((env && env.IMAGE_HASH_INBOX) || '').trim();
  if (raw) {
    addIfDir(path.resolve(raw));
    if (!path.isAbsolute(raw)) {
      const underDir = path.resolve(resolvedDir, raw);
      if (underDir !== path.resolve(raw)) addIfDir(underDir);
    }
  }
  return [...dirs];
}

/**
 * @param {string} resolvedDir
 * @param {string} inboxDir
 * @returns {string[]}
 */
function listInboxFiles(resolvedDir, inboxDir) {
  const results = [];
  /** @param {string} current */
  const walk = (current) => {
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch (err) {
      if (err && err.code === 'ENOENT') return;
      throw err;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.isFile() || !isInboxCandidateFile(entry.name)) continue;
      let stat;
      try {
        stat = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (!stat.isFile() || stat.isSymbolicLink()) continue;
      results.push(path.relative(resolvedDir, full));
    }
  };
  walk(inboxDir);
  return results;
}

/**
 * @param {string} dir
 * @returns {void}
 */
function pruneEmptyDirs(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'EACCES' || err.code === 'EPERM')) return;
    throw err;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    const child = path.join(dir, entry.name);
    pruneEmptyDirs(child);
    try {
      fs.rmdirSync(child);
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTEMPTY' || err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES')) continue;
      throw err;
    }
  }
}

/**
 * @param {string} dir
 * @returns {string[]} sorted runtime file basenames in dir (non-recursive)
 */
function listRuntimeFiles(dir) {
  const resolved = path.resolve(dir);
  let entries;
  try {
    entries = fs.readdirSync(resolved, { withFileTypes: true });
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      throw new Error(`target data directory not found: ${resolved}`, { cause: err });
    }
    throw err;
  }
  const names = [];
  for (const entry of entries) {
    if (!isRuntimeDataFile(entry.name)) continue;
    if (entry.isDirectory()) continue;
    let stat;
    try {
      stat = fs.lstatSync(path.join(resolved, entry.name));
    } catch {
      continue;
    }
    if (stat.isFile() || stat.isSymbolicLink()) names.push(entry.name);
  }
  return names.sort();
}

/**
 * @param {{ dir?: string, confirm?: boolean, env?: NodeJS.ProcessEnv }} [options]
 * @returns {{ dir: string, confirm: boolean, dryRun: boolean, files: string[], removed: string[] }}
 */
function wipeData({ dir = process.cwd(), confirm = false, env = process.env } = {}) {
  const resolvedDir = path.resolve(dir);
  const stat = (() => {
    try {
      return fs.statSync(resolvedDir);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        throw new Error(`target data directory not found: ${resolvedDir}`, { cause: err });
      }
      throw err;
    }
  })();
  if (!stat.isDirectory()) {
    throw new Error(`target data directory is not a directory: ${resolvedDir}`);
  }
  const inboxDirs = resolveInboxDirs(resolvedDir, env);
  const files = [
    ...listRuntimeFiles(resolvedDir),
    ...resolveConfiguredQrFiles(resolvedDir, env && env.WA_QR_OUT_PATH),
    ...inboxDirs.flatMap((inboxDir) => listInboxFiles(resolvedDir, inboxDir)),
  ];
  const uniqueFiles = [...new Set(files)].sort();
  const removed = [];
  if (confirm) {
    for (const name of uniqueFiles) {
      const target = path.join(resolvedDir, name);
      try {
        fs.unlinkSync(target);
        removed.push(name);
      } catch (err) {
        if (err && err.code === 'ENOENT') continue;
        throw err;
      }
    }
    for (const inboxDir of inboxDirs) {
      const removedFromInbox = removed.some((name) => isStrictlyInside(inboxDir, path.join(resolvedDir, name)));
      if (removedFromInbox) pruneEmptyDirs(inboxDir);
    }
  }
  return { dir: resolvedDir, confirm, dryRun: !confirm, files: uniqueFiles, removed };
}

/**
 * @param {string[]} argv
 * @returns {{ dir: string, confirm: boolean, help: boolean }}
 */
function parseArgs(argv) {
  let dir = null;
  let confirm = false;
  let help = false;
  const args = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--confirm') {
      confirm = true;
    } else if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--dir') {
      const next = args[i + 1];
      if (!next || next.startsWith('-')) throw new Error('--dir requires a directory path');
      dir = next;
      i += 1;
    } else if (arg.startsWith('--dir=')) {
      const value = arg.slice('--dir='.length);
      if (!value) throw new Error('--dir requires a directory path');
      dir = value;
    } else if (!arg.startsWith('-') && dir == null) {
      dir = arg;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return { dir: path.resolve(dir || process.cwd()), confirm, help };
}

const HELP_TEXT = [
  'Usage: npm run wipe-data -- [--dir <path>] [--confirm]',
  '',
  'Lists local runtime/PII files (including QR pairing pages and',
  'image-hash-inbox candidates) by default (dry run, deletes nothing).',
  'Pass --confirm to delete them. Never touches source code, .git/, models/,',
  '.env, data/malicious-hosts.json, or data/threat-feed-hosts.json.',
].join('\n');

/**
 * @param {string[]} [argv]
 * @param {{ log?: (line: string) => void }} [io]
 * @returns {number}
 */
function main(argv = process.argv.slice(2), io = console) {
  const log = io && typeof io.log === 'function' ? io.log : console.log;
  const opts = parseArgs(argv);
  if (opts.help) {
    log(HELP_TEXT);
    return 0;
  }
  const result = wipeData({ dir: opts.dir, confirm: opts.confirm });
  if (!opts.confirm) {
    if (!result.files.length) {
      log(`No local runtime data files found in ${result.dir}.`);
    } else {
      log(`Dry run in ${result.dir}: no files deleted. Re-run with --confirm to delete:`);
      for (const file of result.files) log(`  ${path.join(result.dir, file)}`);
    }
    log('Run `npm run wipe-data -- --confirm` to delete these files.');
    return 0;
  }
  if (!result.removed.length) {
    log(`No local runtime data files found to delete in ${result.dir}.`);
  } else {
    log(`Deleted ${result.removed.length} local runtime data file(s) from ${result.dir}:`);
    for (const file of result.removed) log(`  ${path.join(result.dir, file)}`);
  }
  return 0;
}

if (require.main === module) {
  try {
    process.exitCode = main();
  } catch (err) {
    console.error(`wipe-data: ${err && err.message ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}

module.exports = {
  RUNTIME_PREFIXES,
  QR_FILE_PATTERN,
  isRuntimeDataFile,
  isInboxCandidateFile,
  listRuntimeFiles,
  wipeData,
  parseArgs,
  HELP_TEXT,
  main,
};
