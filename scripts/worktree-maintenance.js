#!/usr/bin/env node
// @ts-check
'use strict';

/**
 * Audit and maintain git worktrees created by local multi-agent runs:
 *  - Report (and with `--apply`, remove) secondary worktrees whose HEAD is
 *    already merged into the base ref and whose working tree is clean.
 *  - Symlink `node_modules` from the main checkout into a target worktree
 *    when `package-lock.json` matches identically, avoiding duplicate ~60 MB
 *    `npm ci` installs across agent worktrees.
 *
 * Safe by default: never modifies disk unless `--apply` is passed.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

/**
 * @typedef {{
 *   path: string,
 *   head: string | null,
 *   branch: string | null,
 *   bare: boolean,
 *   detached: boolean,
 *   locked: boolean,
 *   prunable: boolean,
 * }} WorktreeEntry
 */

/**
 * @typedef {{
 *   path: string,
 *   branch: string | null,
 *   head: string | null,
 *   status: 'main' | 'locked' | 'missing' | 'dirty' | 'unmerged' | 'merged-clean',
 *   removable: boolean,
 *   hasNodeModulesDir: boolean,
 *   hasNodeModulesSymlink: boolean,
 * }} WorktreeInspection
 */

/**
 * Parse `git worktree list --porcelain` output into structured entries.
 * @param {string} output
 * @returns {WorktreeEntry[]}
 */
function parseWorktreeListPorcelain(output) {
  /** @type {WorktreeEntry[]} */
  const entries = [];
  /** @type {WorktreeEntry | null} */
  let current = null;

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      if (current) {
        entries.push(current);
        current = null;
      }
      continue;
    }
    if (line.startsWith('worktree ')) {
      if (current) entries.push(current);
      current = {
        path: line.slice('worktree '.length),
        head: null,
        branch: null,
        bare: false,
        detached: false,
        locked: false,
        prunable: false,
      };
      continue;
    }
    if (!current) continue;
    if (line.startsWith('HEAD ')) current.head = line.slice('HEAD '.length);
    else if (line.startsWith('branch ')) current.branch = line.slice('branch '.length);
    else if (line === 'bare') current.bare = true;
    else if (line === 'detached') current.detached = true;
    else if (line === 'locked' || line.startsWith('locked ')) current.locked = true;
    else if (line === 'prunable' || line.startsWith('prunable ')) current.prunable = true;
  }
  if (current) entries.push(current);
  return entries;
}

/**
 * Run a git command synchronously and return its result.
 * @param {string[]} args
 * @param {string} cwd
 * @returns {{ status: number, stdout: string, stderr: string }}
 */
function runGit(args, cwd) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (res.error) {
    throw new Error(`git ${args.join(' ')} failed: ${res.error.message}`);
  }
  return {
    status: res.status === null ? 1 : res.status,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
  };
}

/**
 * Compute SHA-256 hex digest of a text lockfile with line endings normalized
 * (`\r\n` -> `\n`) so Windows `core.autocrlf` checkouts match LF lockfiles,
 * or null if the file does not exist.
 * @param {string} filePath
 * @returns {string | null}
 */
function hashFileSha256(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const content = fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
  const hash = crypto.createHash('sha256');
  hash.update(content, 'utf8');
  return hash.digest('hex');
}

/**
 * Inspect `node_modules` state inside a directory without following symlinks.
 * @param {string} dirPath
 * @returns {{ hasNodeModulesDir: boolean, hasNodeModulesSymlink: boolean }}
 */
function inspectNodeModules(dirPath) {
  const target = path.join(dirPath, 'node_modules');
  try {
    const stat = fs.lstatSync(target);
    return {
      hasNodeModulesDir: stat.isDirectory() && !stat.isSymbolicLink(),
      hasNodeModulesSymlink: stat.isSymbolicLink(),
    };
  } catch {
    // Missing node_modules is expected in freshly created worktrees.
    return { hasNodeModulesDir: false, hasNodeModulesSymlink: false };
  }
}

/**
 * Resolve the base ref to check merge status against (`origin/main` preferred, then `main`).
 * @param {string} repoDir
 * @param {string | null} [explicitBase]
 * @returns {string}
 */
function resolveBaseRef(repoDir, explicitBase = null) {
  const candidates = explicitBase ? [explicitBase] : ['origin/main', 'main', 'HEAD'];
  for (const ref of candidates) {
    const check = runGit(['rev-parse', '--verify', '--quiet', ref], repoDir);
    if (check.status === 0) return ref;
  }
  throw new Error(`Unable to resolve base git ref (${candidates.join(', ')})`);
}

/**
 * Inspect all worktrees in a repository and classify which secondary worktrees
 * are safe to remove (merged into `baseRef` and working tree clean).
 * @param {string} repoDir
 * @param {{ baseRef?: string | null }} [options]
 * @returns {{ baseRef: string, mainPath: string, inspections: WorktreeInspection[] }}
 */
function inspectWorktrees(repoDir, options = {}) {
  const listRes = runGit(['worktree', 'list', '--porcelain'], repoDir);
  if (listRes.status !== 0) {
    throw new Error(`git worktree list failed: ${listRes.stderr.trim()}`);
  }
  const entries = parseWorktreeListPorcelain(listRes.stdout);
  if (entries.length === 0) {
    throw new Error(`No git worktrees found for ${repoDir}`);
  }
  const mainPath = entries[0].path;
  const baseRef = resolveBaseRef(mainPath, options.baseRef || null);

  /** @type {WorktreeInspection[]} */
  const inspections = entries.map((entry, idx) => {
    if (idx === 0) {
      return {
        path: entry.path,
        branch: entry.branch,
        head: entry.head,
        status: 'main',
        removable: false,
        ...inspectNodeModules(entry.path),
      };
    }
    if (entry.locked) {
      return {
        path: entry.path,
        branch: entry.branch,
        head: entry.head,
        status: 'locked',
        removable: false,
        ...inspectNodeModules(entry.path),
      };
    }
    if (entry.prunable || !fs.existsSync(entry.path)) {
      return {
        path: entry.path,
        branch: entry.branch,
        head: entry.head,
        status: 'missing',
        removable: true,
        hasNodeModulesDir: false,
        hasNodeModulesSymlink: false,
      };
    }

    const nm = inspectNodeModules(entry.path);
    const statusRes = runGit(['status', '--porcelain', '--untracked-files=normal'], entry.path);
    const dirtyLines = statusRes.stdout.split(/\r?\n/).filter((line) => line.length > 0);
    if (statusRes.status !== 0 || dirtyLines.length > 0) {
      return {
        path: entry.path,
        branch: entry.branch,
        head: entry.head,
        status: 'dirty',
        removable: false,
        ...nm,
      };
    }

    const merged =
      entry.head !== null &&
      runGit(['merge-base', '--is-ancestor', entry.head, baseRef], mainPath).status === 0;
    return {
      path: entry.path,
      branch: entry.branch,
      head: entry.head,
      status: merged ? 'merged-clean' : 'unmerged',
      removable: merged,
      ...nm,
    };
  });

  return { baseRef, mainPath, inspections };
}

/**
 * Compare whether an existing symlink/junction points to `sourcePath`,
 * tolerating Windows junction realpath / trailing-separator differences.
 * @param {string} linkPath
 * @param {string} sourcePath
 * @returns {boolean}
 */
function pointsToSameTarget(linkPath, sourcePath) {
  try {
    return fs.realpathSync(linkPath) === fs.realpathSync(sourcePath);
  } catch {
    // Broken link or unreadable target does not match.
    return false;
  }
}

/**
 * Ensure `node_modules` (including symlink/junction form) is ignored in the
 * repository's local exclude file if `.gitignore` does not already ignore it.
 * @param {string} worktreeDir
 */
function ensureNodeModulesIgnored(worktreeDir) {
  const check = runGit(['check-ignore', '--quiet', 'node_modules'], worktreeDir);
  if (check.status === 0) return;
  const excludeRes = runGit(['rev-parse', '--git-path', 'info/exclude'], worktreeDir);
  if (excludeRes.status !== 0) return;
  const excludePath = path.resolve(worktreeDir, excludeRes.stdout.trim());
  const existing = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf8') : '';
  const lines = existing.split(/\r?\n/).map((l) => l.trim());
  if (lines.includes('node_modules')) return;
  fs.mkdirSync(path.dirname(excludePath), { recursive: true });
  const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
  fs.appendFileSync(excludePath, `${prefix}node_modules\n`, 'utf8');
}

/**
 * Symlink `<mainPath>/node_modules` into `<targetWorktree>/node_modules` only
 * when both checkouts have identical `package-lock.json` SHA-256 digests.
 * @param {string} mainPath
 * @param {string} targetWorktree
 * @param {{ apply?: boolean, replace?: boolean }} [options]
 * @returns {{ ok: boolean, action: string, reason: string }}
 */
function linkNodeModules(mainPath, targetWorktree, options = {}) {
  const apply = Boolean(options.apply);
  const replace = Boolean(options.replace);
  const sourceModules = path.join(mainPath, 'node_modules');
  const destModules = path.join(targetWorktree, 'node_modules');

  if (path.resolve(mainPath) === path.resolve(targetWorktree)) {
    return { ok: false, action: 'skip', reason: 'target is the main worktree' };
  }
  if (!fs.existsSync(sourceModules)) {
    return { ok: false, action: 'skip', reason: `main node_modules missing at ${sourceModules}` };
  }
  const mainLock = hashFileSha256(path.join(mainPath, 'package-lock.json'));
  const targetLock = hashFileSha256(path.join(targetWorktree, 'package-lock.json'));
  if (!mainLock || !targetLock || mainLock !== targetLock) {
    return { ok: false, action: 'skip', reason: 'package-lock.json differs or is missing; run npm ci instead' };
  }

  /** @type {fs.Stats | null} */
  let existingStat = null;
  try {
    existingStat = fs.lstatSync(destModules);
  } catch {
    // Destination does not exist yet.
  }

  if (existingStat) {
    if (existingStat.isSymbolicLink() && pointsToSameTarget(destModules, sourceModules)) {
      if (apply) ensureNodeModulesIgnored(targetWorktree);
      return { ok: true, action: 'noop', reason: 'already symlinked to main node_modules' };
    }
    if (!replace) {
      return {
        ok: false,
        action: 'skip',
        reason: 'node_modules already exists (pass --replace-node-modules with --apply to replace)',
      };
    }
    if (apply) {
      fs.rmSync(destModules, { recursive: true, force: true });
    }
  }

  if (!apply) {
    return {
      ok: true,
      action: existingStat ? 'would-replace-symlink' : 'would-symlink',
      reason: `${destModules} -> ${sourceModules}`,
    };
  }

  const symlinkType = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(sourceModules, destModules, symlinkType);
  ensureNodeModulesIgnored(targetWorktree);
  return { ok: true, action: 'symlinked', reason: `${destModules} -> ${sourceModules}` };
}

/**
 * Remove removable worktrees (`merged-clean` or `missing`) when `apply` is true.
 * @param {string} mainPath
 * @param {WorktreeInspection[]} inspections
 * @param {{ apply?: boolean }} [options]
 * @returns {{ removed: string[], pruned: boolean, skipped: number }}
 */
function pruneMergedWorktrees(mainPath, inspections, options = {}) {
  const apply = Boolean(options.apply);
  /** @type {string[]} */
  const removed = [];
  let hasMissing = false;

  for (const item of inspections) {
    if (!item.removable) continue;
    if (item.status === 'missing') {
      hasMissing = true;
      removed.push(item.path);
      continue;
    }
    if (apply) {
      if (item.hasNodeModulesSymlink) {
        fs.rmSync(path.join(item.path, 'node_modules'), { force: true });
      }
      const res = runGit(['worktree', 'remove', item.path], mainPath);
      if (res.status !== 0) {
        throw new Error(`git worktree remove ${item.path} failed: ${res.stderr.trim()}`);
      }
    }
    removed.push(item.path);
  }

  let pruned = false;
  if (apply && (hasMissing || removed.length > 0)) {
    const pruneRes = runGit(['worktree', 'prune'], mainPath);
    if (pruneRes.status !== 0) {
      throw new Error(`git worktree prune failed: ${pruneRes.stderr.trim()}`);
    }
    pruned = true;
  }

  return {
    removed,
    pruned,
    skipped: inspections.length - removed.length,
  };
}

/**
 * Parse CLI arguments for `scripts/worktree-maintenance.js`.
 * @param {string[]} argv
 */
function parseArgs(argv) {
  let apply = false;
  let replaceNodeModules = false;
  let json = false;
  /** @type {string | null} */
  let baseRef = null;
  /** @type {string | null} */
  let linkTarget = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--apply') apply = true;
    else if (arg === '--dry-run') apply = false;
    else if (arg === '--replace-node-modules') replaceNodeModules = true;
    else if (arg === '--json') json = true;
    else if (arg === '--base' && i + 1 < argv.length) {
      baseRef = argv[i + 1];
      i += 1;
    } else if (arg === '--link-node-modules' && i + 1 < argv.length) {
      linkTarget = argv[i + 1];
      i += 1;
    } else if (arg === '--help' || arg === '-h') {
      return { help: true, apply, replaceNodeModules, json, baseRef, linkTarget };
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { help: false, apply, replaceNodeModules, json, baseRef, linkTarget };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      'Usage: node scripts/worktree-maintenance.js [--dry-run | --apply] [--base <ref>] [--link-node-modules <path> [--replace-node-modules]] [--json]'
    );
    return;
  }

  const repoDir = process.cwd();
  const { baseRef, mainPath, inspections } = inspectWorktrees(repoDir, { baseRef: opts.baseRef });

  if (opts.linkTarget) {
    const linkResult = linkNodeModules(mainPath, path.resolve(opts.linkTarget), {
      apply: opts.apply,
      replace: opts.replaceNodeModules,
    });
    if (opts.json) {
      console.log(JSON.stringify(linkResult, null, 2));
    } else {
      console.log(`[${linkResult.action}] ${linkResult.reason}`);
    }
    if (!linkResult.ok) process.exit(1);
    return;
  }

  const summary = pruneMergedWorktrees(mainPath, inspections, { apply: opts.apply });
  const counts = inspections.reduce((acc, item) => {
    acc[item.status] = (acc[item.status] || 0) + 1;
    return acc;
  }, /** @type {Record<string, number>} */ ({}));
  const duplicateNodeModules = inspections.filter((i) => i.status !== 'main' && i.hasNodeModulesDir).length;

  if (opts.json) {
    console.log(
      JSON.stringify(
        {
          mode: opts.apply ? 'apply' : 'dry-run',
          baseRef,
          mainPath,
          totalWorktrees: inspections.length,
          duplicateNodeModules,
          counts,
          removable: summary.removed,
          pruned: summary.pruned,
        },
        null,
        2
      )
    );
    return;
  }

  console.log(
    `Worktree audit (${opts.apply ? 'apply' : 'dry-run'}, base=${baseRef}): ` +
      `${inspections.length} total, ${summary.removed.length} removable, ${duplicateNodeModules} duplicate node_modules dirs`
  );
  console.log(`Status counts: ${JSON.stringify(counts)}`);
  for (const p of summary.removed) {
    console.log(`  ${opts.apply ? 'removed' : 'would remove'}: ${p}`);
  }
  if (!opts.apply && summary.removed.length > 0) {
    console.log('Re-run with --apply to remove merged clean worktrees.');
  }
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error(`[ERROR] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

module.exports = {
  parseWorktreeListPorcelain,
  hashFileSha256,
  inspectWorktrees,
  linkNodeModules,
  pruneMergedWorktrees,
  parseArgs,
};
