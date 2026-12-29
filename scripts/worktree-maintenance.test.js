'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  parseWorktreeListPorcelain,
  inspectWorktrees,
  linkNodeModules,
  pruneMergedWorktrees,
  parseArgs,
} = require('./worktree-maintenance');

function git(args, cwd) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  return res.stdout.trim();
}

function createTempRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-maint-'));
  const mainDir = path.join(root, 'main');
  fs.mkdirSync(mainDir);
  git(['init', '-b', 'main'], mainDir);
  git(['config', 'user.email', 'test@example.com'], mainDir);
  git(['config', 'user.name', 'Test User'], mainDir);
  fs.writeFileSync(path.join(mainDir, 'package-lock.json'), '{"lockfileVersion":3,"name":"demo"}\n');
  fs.mkdirSync(path.join(mainDir, 'node_modules'));
  fs.writeFileSync(path.join(mainDir, 'node_modules', '.sentinel'), 'ok');
  fs.writeFileSync(path.join(mainDir, '.gitignore'), 'node_modules/\n');
  git(['add', 'package-lock.json', '.gitignore'], mainDir);
  git(['commit', '-m', 'init'], mainDir);
  return { root, mainDir };
}

describe('worktree-maintenance', () => {
  it('parses git worktree list --porcelain output', () => {
    const sample = [
      'worktree /repo/main',
      'HEAD 1111111111111111111111111111111111111111',
      'branch refs/heads/main',
      '',
      'worktree /repo/wt-a',
      'HEAD 2222222222222222222222222222222222222222',
      'detached',
      'locked reason',
      '',
      'worktree /repo/wt-missing',
      'HEAD 3333333333333333333333333333333333333333',
      'branch refs/heads/old',
      'prunable gitdir file points to non-existent location',
      '',
    ].join('\n');

    const entries = parseWorktreeListPorcelain(sample);
    assert.equal(entries.length, 3);
    assert.equal(entries[0].branch, 'refs/heads/main');
    assert.equal(entries[1].detached, true);
    assert.equal(entries[1].locked, true);
    assert.equal(entries[2].prunable, true);
  });

  it('classifies merged-clean, dirty, unmerged, and locked worktrees and only prunes merged-clean on --apply', () => {
    const { root, mainDir } = createTempRepo();
    try {
      const mergedDir = path.join(root, 'wt-merged');
      const dirtyDir = path.join(root, 'wt-dirty');
      const unmergedDir = path.join(root, 'wt-unmerged');
      const lockedDir = path.join(root, 'wt-locked');

      git(['worktree', 'add', '-b', 'feat-merged', mergedDir, 'main'], mainDir);
      git(['worktree', 'add', '-b', 'feat-dirty', dirtyDir, 'main'], mainDir);
      fs.writeFileSync(path.join(dirtyDir, 'uncommitted.txt'), 'wip');

      git(['worktree', 'add', '-b', 'feat-unmerged', unmergedDir, 'main'], mainDir);
      fs.writeFileSync(path.join(unmergedDir, 'new.txt'), 'unmerged');
      git(['add', 'new.txt'], unmergedDir);
      git(['commit', '-m', 'unmerged commit'], unmergedDir);

      git(['worktree', 'add', '-b', 'feat-locked', lockedDir, 'main'], mainDir);
      git(['worktree', 'lock', lockedDir], mainDir);

      const { inspections } = inspectWorktrees(mainDir, { baseRef: 'main' });
      const byPath = new Map(inspections.map((i) => [fs.realpathSync(i.path), i]));
      assert.equal(byPath.get(fs.realpathSync(mainDir)).status, 'main');
      assert.equal(byPath.get(fs.realpathSync(mergedDir)).status, 'merged-clean');
      assert.equal(byPath.get(fs.realpathSync(dirtyDir)).status, 'dirty');
      assert.equal(byPath.get(fs.realpathSync(unmergedDir)).status, 'unmerged');
      assert.equal(byPath.get(fs.realpathSync(lockedDir)).status, 'locked');

      // Dry-run does not remove anything on disk.
      const dry = pruneMergedWorktrees(mainDir, inspections, { apply: false });
      assert.equal(dry.removed.length, 1);
      assert.equal(fs.existsSync(mergedDir), true);

      // Apply removes only the merged-clean worktree and preserves dirty/unmerged/locked.
      const applied = pruneMergedWorktrees(mainDir, inspections, { apply: true });
      assert.equal(applied.removed.length, 1);
      assert.equal(applied.pruned, true);
      assert.equal(fs.existsSync(mergedDir), false);
      assert.equal(fs.existsSync(dirtyDir), true);
      assert.equal(fs.existsSync(unmergedDir), true);
      assert.equal(fs.existsSync(lockedDir), true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('symlinks node_modules only when package-lock.json matches and respects dry-run', () => {
    const { root, mainDir } = createTempRepo();
    try {
      const wtDir = path.join(root, 'wt-link');
      git(['worktree', 'add', '-b', 'feat-link', wtDir, 'main'], mainDir);

      // Dry-run reports would-symlink without creating it.
      const dry = linkNodeModules(mainDir, wtDir, { apply: false });
      assert.equal(dry.ok, true);
      assert.equal(dry.action, 'would-symlink');
      assert.equal(fs.existsSync(path.join(wtDir, 'node_modules')), false);

      // Apply creates the symlink and keeps git status clean (even when .gitignore has `node_modules/`).
      const applied = linkNodeModules(mainDir, wtDir, { apply: true });
      assert.equal(applied.ok, true);
      assert.equal(applied.action, 'symlinked');
      assert.equal(fs.lstatSync(path.join(wtDir, 'node_modules')).isSymbolicLink(), true);
      assert.equal(git(['status', '--porcelain'], wtDir), '');

      // Second call is a clean noop.
      const noop = linkNodeModules(mainDir, wtDir, { apply: true });
      assert.equal(noop.ok, true);
      assert.equal(noop.action, 'noop');

      // Refuses when package-lock.json diverges.
      fs.writeFileSync(path.join(wtDir, 'package-lock.json'), '{"lockfileVersion":3,"name":"different"}\n');
      const mismatch = linkNodeModules(mainDir, wtDir, { apply: true, replace: true });
      assert.equal(mismatch.ok, false);
      assert.match(mismatch.reason, /package-lock\.json differs/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('parses CLI flags and rejects unknown arguments', () => {
    assert.deepEqual(parseArgs(['--apply', '--base', 'main', '--json']), {
      help: false,
      apply: true,
      replaceNodeModules: false,
      json: true,
      baseRef: 'main',
      linkTarget: null,
    });
    assert.throws(() => parseArgs(['--bogus']), /Unknown argument/);
  });
});
