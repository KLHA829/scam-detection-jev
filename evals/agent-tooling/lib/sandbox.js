// @ts-check
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '../../..');

/**
 * Copy a file or directory recursively.
 * @param {string} src
 * @param {string} dst
 */
function copyRecursive(src, dst) {
  const st = fs.lstatSync(src);
  if (st.isSymbolicLink()) {
    const target = fs.readlinkSync(src);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.symlinkSync(target, dst);
    return;
  }
  if (st.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true });
    for (const entry of fs.readdirSync(src)) {
      copyRecursive(path.join(src, entry), path.join(dst, entry));
    }
    return;
  }
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}

/**
 * Load a profile descriptor (`current`, `baseline`, or custom directory path).
 * @param {string} profileArg
 */
function loadProfile(profileArg) {
  const evalRoot = path.resolve(__dirname, '..');
  if (!profileArg || profileArg === 'current') {
    const defaultInstructions = [];
    if (fs.existsSync(path.join(REPO_ROOT, 'AGENTS.md'))) defaultInstructions.push('./AGENTS.md');
    if (fs.existsSync(path.join(REPO_ROOT, 'CLAUDE.md'))) defaultInstructions.push('./CLAUDE.md');
    return {
      name: 'current',
      dir: evalRoot,
      systemPromptPath: path.join(evalRoot, 'system-prompt.md'),
      instructions: defaultInstructions,
      claudeModeInstructions: ['./CLAUDE.md'],
      fileOverrides: {},
      removePaths: [],
      overlayWorkingTree: true,
    };
  }

  const candidateDir = path.isAbsolute(profileArg)
    ? profileArg
    : fs.existsSync(path.join(evalRoot, 'profiles', profileArg))
      ? path.join(evalRoot, 'profiles', profileArg)
      : path.resolve(profileArg);

  const metaPath = path.join(candidateDir, 'profile.json');
  if (!fs.existsSync(metaPath)) {
    throw new Error(`Profile not found: ${metaPath}`);
  }
  const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  return {
    name: meta.name || path.basename(candidateDir),
    dir: candidateDir,
    systemPromptPath: path.resolve(candidateDir, meta.systemPrompt || 'system-prompt.md'),
    instructions: Array.isArray(meta.instructions) ? meta.instructions : ['./AGENTS.md'],
    claudeModeInstructions: Array.isArray(meta.claudeModeInstructions)
      ? meta.claudeModeInstructions
      : ['./CLAUDE.md'],
    fileOverrides: meta.fileOverrides || {},
    removePaths: Array.isArray(meta.removePaths) ? meta.removePaths : [],
    overlayWorkingTree: Boolean(meta.overlayWorkingTree),
  };
}

/**
 * Overlay uncommitted live tooling files from REPO_ROOT into the sandbox
 * when evaluating `--profile current` before changes are committed.
 * @param {string} workspaceDir
 */
function overlayLiveToolingFiles(workspaceDir) {
  const candidates = [
    'AGENTS.md',
    'CLAUDE.md',
    'package.json',
    'eslint.config.js',
    'tsconfig.json',
    'formal/lean/README.md',
    'formal/lean/verify.sh',
    'scripts/ci-static-gates.js',
    'scripts/boundaries.js',
    'scripts/run-tests.js',
    'scripts/agent-preflight.js',
    'scripts/worktree-setup.js',
  ];
  for (const rel of candidates) {
    const src = path.join(REPO_ROOT, rel);
    const dst = path.join(workspaceDir, rel);
    if (fs.existsSync(src)) {
      copyRecursive(src, dst);
    }
  }
  // Overlay all tracked/new skills under .cursor/skills (excluding untracked verify-scam-bot evidence)
  const skillsRoot = path.join(REPO_ROOT, '.cursor/skills');
  if (fs.existsSync(skillsRoot)) {
    for (const entry of fs.readdirSync(skillsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === 'verify-scam-bot') continue;
      const srcDir = path.join(skillsRoot, entry.name);
      const dstDir = path.join(workspaceDir, '.cursor/skills', entry.name);
      fs.rmSync(dstDir, { recursive: true, force: true });
      copyRecursive(srcDir, dstDir);
    }
  }
}

/**
 * Read provider config from user's opencode.json, stripping any unrelated fields.
 * @param {string} providerConfigPath
 */
function loadProviderConfig(providerConfigPath) {
  const resolved = providerConfigPath.startsWith('~/')
    ? path.join(os.homedir(), providerConfigPath.slice(2))
    : path.resolve(providerConfigPath);
  const raw = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  return raw.provider || {};
}

/**
 * Create an isolated sandbox workspace and opencode config directory for one eval case.
 * @param {{
 *   caseDef: any,
 *   profile: ReturnType<typeof loadProfile>,
 *   providerConfigPath: string,
 *   repoRoot?: string,
 * }} opts
 */
function createSandbox({ caseDef, profile, providerConfigPath, repoRoot = REPO_ROOT }) {
  const suffix = crypto.randomBytes(4).toString('hex');
  const rootDir = path.join(os.tmpdir(), `scam-eval-${caseDef.id}-${suffix}`);
  const workspaceDir = path.join(rootDir, 'workspace');
  const configDir = path.join(rootDir, 'opencode-cfg');

  fs.mkdirSync(rootDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(rootDir, 0o700);
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(configDir, 0o700);

  // Fast local git clone with full commit history (zero interference with main repo)
  const clone = spawnSync(
    'git',
    ['clone', '--local', '--no-hardlinks', '--quiet', repoRoot, workspaceDir],
    { encoding: 'utf8' },
  );
  if (clone.status !== 0) {
    throw new Error(`git clone failed: ${clone.stderr || clone.stdout}`);
  }

  // Ensure git user.name/email exist inside the ephemeral repo for any commit/diff operations
  spawnSync('git', ['config', 'user.name', 'Eval Agent'], { cwd: workspaceDir });
  spawnSync('git', ['config', 'user.email', 'eval-agent@example.invalid'], { cwd: workspaceDir });

  // Apply profile files
  if (profile.overlayWorkingTree) {
    overlayLiveToolingFiles(workspaceDir);
  }
  for (const rel of profile.removePaths) {
    fs.rmSync(path.join(workspaceDir, rel), { recursive: true, force: true });
  }
  for (const [targetRel, srcRel] of Object.entries(profile.fileOverrides)) {
    const src = path.resolve(profile.dir, srcRel);
    const dst = path.join(workspaceDir, targetRel);
    copyRecursive(src, dst);
  }

  // Commit any sandbox profile overlay so `git status` strictly reflects ONLY agent edits
  const dirtyBefore = spawnSync('git', ['status', '--porcelain'], {
    cwd: workspaceDir,
    encoding: 'utf8',
  });
  if ((dirtyBefore.stdout || '').trim().length > 0) {
    spawnSync('git', ['add', '-A'], { cwd: workspaceDir });
    spawnSync('git', ['commit', '--quiet', '--no-verify', '-m', `eval sandbox profile: ${profile.name}`], {
      cwd: workspaceDir,
    });
  }

  // Link node_modules unless the case intentionally simulates a fresh worktree without node_modules
  const mainNodeModules = path.join(repoRoot, 'node_modules');
  if (!caseDef.omitNodeModules && fs.existsSync(mainNodeModules)) {
    fs.symlinkSync(mainNodeModules, path.join(workspaceDir, 'node_modules'));
  }

  // Link formal/lean/.lake build cache so Lean verification runs in seconds
  const mainLakeCache = path.join(repoRoot, 'formal/lean/.lake');
  const sandboxLake = path.join(workspaceDir, 'formal/lean/.lake');
  if (fs.existsSync(mainLakeCache) && !fs.existsSync(sandboxLake)) {
    fs.symlinkSync(mainLakeCache, sandboxLake);
    // Trailing-slash `.lake/` in formal/lean/.gitignore does not ignore a symlink on git status
    const excludePath = path.join(workspaceDir, '.git/info/exclude');
    fs.appendFileSync(excludePath, '\nformal/lean/.lake\nnode_modules\n', 'utf8');
  }

  // Prepare isolated OPENCODE_CONFIG_DIR
  const sysPromptContent = fs.readFileSync(profile.systemPromptPath, 'utf8');
  fs.writeFileSync(path.join(configDir, 'system-prompt.md'), sysPromptContent, 'utf8');

  const rawInstructions =
    caseDef.instructionMode === 'claude'
      ? profile.claudeModeInstructions
      : profile.instructions;

  // Keep only instruction files that actually exist in the sandbox workspace!
  const activeInstructions = rawInstructions.filter((rel) =>
    fs.existsSync(path.join(workspaceDir, rel)),
  );

  const opencodeConfig = {
    $schema: 'https://opencode.ai/config.json',
    instructions: activeInstructions,
    agent: {
      eval: {
        description: `Eval agent (${profile.name})`,
        mode: 'primary',
        prompt: '{file:./system-prompt.md}',
      },
    },
    provider: loadProviderConfig(providerConfigPath),
  };
  const opencodeJsonPath = path.join(configDir, 'opencode.json');
  fs.writeFileSync(
    opencodeJsonPath,
    `${JSON.stringify(opencodeConfig, null, 2)}\n`,
    { encoding: 'utf8', mode: 0o600 },
  );
  fs.chmodSync(opencodeJsonPath, 0o600);

  // Build isolated environment for the agent run
  /** @type {NodeJS.ProcessEnv} */
  const env = {
    ...process.env,
    OPENCODE_CONFIG_DIR: configDir,
  };

  // Optional case-specific setup hook (can mutate env or workspace)
  const caseState = typeof caseDef.setup === 'function'
    ? caseDef.setup({ workspaceDir, rootDir, configDir, env, repoRoot: REPO_ROOT, profile }) || {}
    : {};

  // Snapshot git status baseline (so we know what the agent changed)
  const cleanup = () => {
    try {
      fs.rmSync(rootDir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup errors
    }
  };

  return {
    rootDir,
    workspaceDir,
    configDir,
    env,
    activeInstructions,
    caseState,
    cleanup,
  };
}

module.exports = {
  REPO_ROOT,
  loadProfile,
  createSandbox,
};
