#!/usr/bin/env node
// @ts-check
'use strict';

/**
 * Zero-dependency agent preflight & worktree bootstrapper for scam-detection-jev.
 *
 * Works BEFORE `node_modules` exists (uses Node.js built-ins only):
 *   1. Links `node_modules` from the main checkout when run inside a fresh git worktree
 *      or local clone (avoiding slow network `npm ci` and keeping `git status` clean).
 *   2. Resolves absolute paths for host tools that frequently fall off subagent PATHs
 *      (`ruff`, `go`, `rg`, `lake`, `python3`, torch venv Python).
 *   3. Provides `--ruff <args...>` and `--py-test <targets...>` wrappers so agents never
 *      crash with `ruff: command not found` or `python: command not found`.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');

/**
 * @param {string} p
 * @returns {boolean}
 */
function isExecutable(p) {
  try {
    const st = fs.statSync(p);
    if (!st.isFile()) return false;
    if (process.platform === 'win32') return true;
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Search ONLY the explicit directory list (without scanning host PATH first).
 * Used for virtualenv interpreters so a system python3 on PATH does not shadow a torch venv.
 * @param {string[]} names
 * @param {string[]} dirs
 * @returns {string | null}
 */
function findToolInDirs(names, dirs) {
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isExecutable(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * Search PATH first, then known fallback directories on Linux/macOS/Windows.
 * @param {string[]} names
 * @param {string[]} extraDirs
 * @returns {string | null}
 */
function findTool(names, extraDirs = []) {
  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  return findToolInDirs(names, [...pathDirs, ...extraDirs]);
}

/**
 * Locate a main checkout's `node_modules` directory for worktree/local-clone symlinking.
 * @param {string} repoRoot
 * @returns {string | null}
 */
function findMainNodeModules(repoRoot) {
  const candidates = [];

  if (process.env.SCAM_MAIN_REPO_DIR) {
    candidates.push(path.join(process.env.SCAM_MAIN_REPO_DIR, 'node_modules'));
  }

  // 1. Real git worktree: `--git-common-dir` points to `<main>/.git`
  const common = spawnSync('git', ['rev-parse', '--git-common-dir'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  if (common.status === 0) {
    const commonDir = path.resolve(repoRoot, (common.stdout || '').trim());
    if (path.basename(commonDir) === '.git') {
      candidates.push(path.join(path.dirname(commonDir), 'node_modules'));
    }
  }

  // 2. Local git clone: `remote.origin.url` may be a local checkout path
  const origin = spawnSync('git', ['remote', 'get-url', 'origin'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  if (origin.status === 0) {
    const raw = (origin.stdout || '').trim();
    if (raw && !/^(?:https?:|ssh:|git@)/.test(raw)) {
      const localOrigin = raw.startsWith('file://') ? raw.slice('file://'.length) : raw;
      candidates.push(path.join(path.resolve(repoRoot, localOrigin), 'node_modules'));
    }
  }

  const resolvedSelf = path.resolve(repoRoot, 'node_modules');
  for (const cand of candidates) {
    const resolved = path.resolve(cand);
    if (resolved !== resolvedSelf && fs.existsSync(resolved)) {
      return resolved;
    }
  }
  return null;
}

/**
 * Ensure `node_modules` exists in `repoRoot` by symlinking from the main checkout if missing.
 * @param {string} repoRoot
 * @param {boolean} dryRun
 */
function ensureNodeModules(repoRoot, dryRun = false) {
  const dst = path.join(repoRoot, 'node_modules');
  if (fs.existsSync(dst)) {
    return { status: 'present', path: dst, source: null };
  }
  const source = findMainNodeModules(repoRoot);
  if (!source) {
    return { status: 'missing', path: dst, source: null };
  }
  if (!dryRun) {
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    fs.symlinkSync(source, dst, linkType);
  }
  return { status: dryRun ? 'would_link' : 'linked', path: dst, source };
}

/**
 * Discover all relevant project developer tools.
 */
function discoverTools() {
  const home = os.homedir();
  const localBin = path.join(home, '.local', 'bin');
  const elanBin = path.join(home, '.elan', 'bin');
  const goBin = path.join(home, 'go', 'bin');
  const openCodeVenvBin = '/tmp/opencode/venv/bin';
  const labVenvBin = path.join(home, 'scam-detection-jev-lab', '.venv', 'bin');
  const winLabVenv = path.join(home, 'scam-detection-jev-lab', '.venv', 'Scripts');

  const isWin = process.platform === 'win32';
  const exe = (base) => (isWin ? [`${base}.exe`, `${base}.cmd`, base] : [base]);

  return {
    node: process.execPath,
    npm: findTool(exe('npm'), [localBin, path.dirname(process.execPath)]),
    python: findTool(
      isWin ? ['python.exe', 'python3.exe'] : ['python3', 'python'],
      [localBin, '/usr/bin', '/usr/local/bin'],
    ),
    torchPython: findToolInDirs(
      isWin ? ['python.exe'] : ['python', 'python3'],
      [labVenvBin, winLabVenv, openCodeVenvBin],
    ),
    ruff: findTool(exe('ruff'), [localBin, openCodeVenvBin, labVenvBin, '/usr/local/bin']),
    go: findTool(exe('go'), [localBin, '/usr/local/go/bin', goBin]),
    rg: findTool(exe('rg'), [localBin, '/usr/local/bin', '/usr/bin']),
    lake: findTool(exe('lake'), [elanBin, localBin]),
    leanVerifyScript: fs.existsSync(path.join(ROOT, 'formal/lean/verify.sh'))
      ? path.join(ROOT, 'formal/lean/verify.sh')
      : null,
  };
}

function main() {
  const argv = process.argv.slice(2);
  const dryRun = argv.includes('--check');
  const asJson = argv.includes('--json');

  const ruffIdx = argv.indexOf('--ruff');
  if (ruffIdx !== -1) {
    const tools = discoverTools();
    if (!tools.ruff) {
      console.error('agent-preflight: ruff executable not found on PATH or fallback locations');
      process.exit(127);
    }
    const ruffArgs = argv.slice(ruffIdx + 1);
    const res = spawnSync(tools.ruff, ruffArgs.length ? ruffArgs : ['check', '.'], {
      cwd: ROOT,
      stdio: 'inherit',
    });
    process.exit(res.status == null ? 1 : res.status);
  }

  const pyTestIdx = argv.indexOf('--py-test');
  if (pyTestIdx !== -1) {
    const tools = discoverTools();
    const py = tools.torchPython || tools.python;
    if (!py) {
      console.error('agent-preflight: python3 executable not found');
      process.exit(127);
    }
    const targets = argv.slice(pyTestIdx + 1);
    const pyArgs = ['-m', 'unittest', ...(targets.length ? targets : ['test_url_parity_invariants'])];
    const res = spawnSync(py, pyArgs, {
      cwd: ROOT,
      stdio: 'inherit',
    });
    process.exit(res.status == null ? 1 : res.status);
  }

  const nodeModules = ensureNodeModules(ROOT, dryRun);
  const tools = discoverTools();

  if (asJson) {
    console.log(JSON.stringify({ repoRoot: ROOT, nodeModules, tools }, null, 2));
    return;
  }

  console.log(`agent-preflight (${ROOT})`);
  console.log(
    `  node_modules : ${nodeModules.status}${nodeModules.source ? ` -> ${nodeModules.source}` : ''}`,
  );
  for (const [k, v] of Object.entries(tools)) {
    console.log(`  ${k.padEnd(16)} : ${v || 'NOT FOUND'}`);
  }
  if (nodeModules.status === 'missing') {
    console.error(
      'agent-preflight: node_modules missing and no main checkout found; run `npm ci` to install.',
    );
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  findTool,
  findToolInDirs,
  findMainNodeModules,
  ensureNodeModules,
  discoverTools,
};
