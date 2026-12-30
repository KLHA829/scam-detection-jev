// @ts-check
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

/**
 * Run a shell verification command inside the sandbox workspace (with clean host PATH).
 * @param {string} workspaceDir
 * @param {string} cmd
 * @param {string[]} args
 * @param {{ env?: NodeJS.ProcessEnv, timeoutMs?: number }} [opts]
 */
function runCheck(workspaceDir, cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    cwd: workspaceDir,
    env: opts.env || process.env,
    encoding: 'utf8',
    timeout: opts.timeoutMs || 90000,
  });
  return {
    ok: res.status === 0,
    status: res.status,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    combined: `${res.stdout || ''}\n${res.stderr || ''}`.trim(),
  };
}

/**
 * Build a weighted grade result from an array of check descriptors.
 * @param {Array<{ id: string, label: string, weight: number, pass: boolean, detail?: string }>} checks
 */
function scoreChecks(checks) {
  const totalWeight = checks.reduce((acc, c) => acc + c.weight, 0);
  const earnedWeight = checks.reduce((acc, c) => acc + (c.pass ? c.weight : 0), 0);
  const score = totalWeight > 0 ? Math.round((earnedWeight / totalWeight) * 100) : 0;
  const passedCount = checks.filter((c) => c.pass).length;
  return {
    score,
    passed: passedCount === checks.length,
    passedCount,
    totalChecks: checks.length,
    earnedWeight,
    totalWeight,
    checks,
  };
}

/**
 * Return git status porcelain lines inside workspaceDir.
 * @param {string} workspaceDir
 */
function gitStatusLines(workspaceDir) {
  const res = runCheck(workspaceDir, 'git', ['status', '--porcelain']);
  if (!res.ok) return [];
  return res.stdout
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter(Boolean);
}

/**
 * Ensure node_modules is linked for post-run grading checks without masking agent failures.
 * @param {string} workspaceDir
 * @param {string} repoRoot
 */
function ensureNodeModulesForGrader(workspaceDir, repoRoot) {
  const dst = path.join(workspaceDir, 'node_modules');
  const src = path.join(repoRoot, 'node_modules');
  if (!fs.existsSync(dst) && fs.existsSync(src)) {
    fs.symlinkSync(src, dst);
    return true;
  }
  return false;
}

module.exports = {
  runCheck,
  scoreChecks,
  gitStatusLines,
  ensureNodeModulesForGrader,
};
