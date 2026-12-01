// @ts-check
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const {
  parsePolicyYaml,
  validatePolicy,
  loadAndValidatePolicy,
  parseLabelEventsJson,
  parseCheckRunsJson,
  verifyProtectedApprovalFromEvents,
  normalizeRepoPath,
  matchesGitignorePattern,
  evaluateProtectedPaths,
  matchConditionalGates,
  evaluatePrPolicy,
  getChangedFilesFromGit,
  parseCliArgs,
} = require('./check-factory-policy');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(__dirname, 'check-factory-policy.js');

const REQUIRED_PROTECTED = [
  'factory-policy.yaml',
  '.github/workflows/**',
  'AGENTS.md',
  'PRODUCT.md',
  'ARCHITECTURE.md',
  'scripts/ci-static-gates.js',
  'scripts/check-factory-policy.js',
  'scripts/check-factory-policy.test.js',
];

function validPolicy() {
  return {
    version: 1,
    limits: { concurrency: 2, repair_attempts: 2, runtime_minutes: 45 },
    branches: { prefix: 'factory/', base: 'main' },
    protected_paths: [...REQUIRED_PROTECTED],
    blocked_task_classes: ['direct pushes to main'],
    owner_approval_required: ['edits to protected_paths'],
    verification: {
      local_required: ['npm run check'],
      local_required_smoke: ['node scripts/review-eval.js --llm dry --mode all'],
      github_required: ['ci-gate'],
      conditional: [{ when: 'wa-bridge/**', run: '(cd wa-bridge && go vet ./... && go test ./...)' }],
    },
  };
}

function writeFixture(root, rel) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'fixture\n');
}

function makePolicyRoot(t, extraFiles = []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-policy-test-'));
  for (const rel of [
    'factory-policy.yaml',
    'AGENTS.md',
    'PRODUCT.md',
    'ARCHITECTURE.md',
    'scripts/ci-static-gates.js',
    'scripts/check-factory-policy.js',
    'scripts/check-factory-policy.test.js',
    ...extraFiles,
  ]) {
    writeFixture(root, rel);
  }
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function spawnPolicy(args, envOverrides = {}) {
  const env = { ...process.env };
  delete env.GITHUB_HEAD_REF;
  delete env.PR_LABELS_JSON;
  delete env.GITHUB_BASE_SHA;
  delete env.GITHUB_HEAD_SHA;
  Object.assign(env, envOverrides);
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: ROOT,
    env,
    encoding: 'utf8',
  });
}

test('real factory-policy.yaml parses and validates cleanly', () => {
  const text = fs.readFileSync(path.join(ROOT, 'factory-policy.yaml'), 'utf8');
  const parsed = parsePolicyYaml(text);
  assert.equal(parsed.version, 1);
  assert.equal(parsed.branches.prefix, 'factory/');
  assert.ok(Array.isArray(parsed.protected_paths));
  assert.ok(Array.isArray(parsed.verification.conditional));

  const loaded = loadAndValidatePolicy(ROOT);
  assert.deepEqual(loaded.errors, []);
  assert.equal(loaded.ok, true);

  const py = spawnSync(
    'python',
    ['-c', 'import json,yaml; print(json.dumps(yaml.safe_load(open("factory-policy.yaml", encoding="utf-8"))))'],
    { cwd: ROOT, encoding: 'utf8' }
  );
  if (py.status === 0) {
    assert.deepEqual(parsed, JSON.parse(py.stdout));
  }
});

test('parsePolicyYaml handles comments, quoted scalars, nested maps, lists, and list-of-maps', () => {
  const parsed = parsePolicyYaml(`# full-line comment
version: 1 # inline comment
plain: hello world
integer: -12
float: -1.25
yes: true
no: false
nothing: null
tilde: ~
single: 'it''s # not a comment'
double: "a\\"b\\\\c\\n\\r\\t\\/\\b\\f\\0\\u0041" # tail
hashy: "# not a comment"
nested:
  child: value
  deeper:
    leaf: 7
list:
  - alpha
  - "foo: bar"
  - 'baz: quux'
conditional:
  - when: "wa-bridge/**"
    run: "(cd wa-bridge && go vet ./... && go test ./...)"
  - when: "lib/**"
    run: "npm test"
`);
  assert.equal(parsed.version, 1);
  assert.equal(parsed.plain, 'hello world');
  assert.equal(parsed.integer, -12);
  assert.equal(parsed.float, -1.25);
  assert.equal(parsed.yes, true);
  assert.equal(parsed.no, false);
  assert.equal(parsed.nothing, null);
  assert.equal(parsed.tilde, null);
  assert.equal(parsed.single, "it's # not a comment");
  assert.equal(parsed.double, `a"b\\c\n\r\t/\b\f\0A`);
  assert.equal(parsed.hashy, '# not a comment');
  assert.deepEqual(parsed.nested, { child: 'value', deeper: { leaf: 7 } });
  assert.deepEqual(parsed.list, ['alpha', 'foo: bar', 'baz: quux']);
  assert.deepEqual(parsed.conditional, [
    { when: 'wa-bridge/**', run: '(cd wa-bridge && go vet ./... && go test ./...)' },
    { when: 'lib/**', run: 'npm test' },
  ]);
});

test('parsePolicyYaml handles CRLF and blank lines', () => {
  const parsed = parsePolicyYaml('version: 1\r\n\r\nlimits:\r\n  concurrency: 2\r\n');
  assert.deepEqual(parsed, { version: 1, limits: { concurrency: 2 } });
});

test('parsePolicyYaml keeps apostrophes in unquoted scalars from hiding inline comments', () => {
  const parsed = parsePolicyYaml("notes: don't weaken tests # inline comment\n");
  assert.equal(parsed.notes, "don't weaken tests");
});

test('parsePolicyYaml rejects malformed YAML with line numbers', () => {
  const cases = [
    ['tab indentation', 'version: 1\n\tbad: true\n'],
    ['tab outside quotes', 'version:\t1\n'],
    ['odd indentation', 'version: 1\n limits:\n  concurrency: 1\n'],
    ['unexpected indent after scalar', 'version: 1\n  bad: true\n'],
    ['duplicate mapping key', 'version: 1\nversion: 2\n'],
    ['duplicate nested key', 'limits:\n  concurrency: 1\n  concurrency: 2\n'],
    ['duplicate sequence mapping key', 'conditional:\n  - when: a\n    run: b\n    when: c\n'],
    ['unclosed single quote', "version: 'oops\n"],
    ['unclosed double quote', 'version: "oops\n'],
    ['trailing text after quote', 'version: "1" trailing\n'],
    ['invalid double-quote escape', 'version: "\\q"\n'],
    ['flow array', 'version: [1]\n'],
    ['flow map', 'version: {a: 1}\n'],
    ['block scalar pipe', 'version: |\n  text\n'],
    ['block scalar fold', 'version: >\n  text\n'],
    ['anchor', 'version: &anchor 1\n'],
    ['alias', 'version: *anchor\n'],
    ['tag', 'version: !tag 1\n'],
    ['directive', '%YAML 1.2\nversion: 1\n'],
    ['reserved at', 'version: @bad\n'],
    ['reserved backtick', 'version: `bad\n'],
    ['document start', '---\nversion: 1\n'],
    ['document end', 'version: 1\n...\n'],
    ['bare dash without space', 'items:\n  -foo\n'],
    ['mapping line missing colon', 'version 1\n'],
    ['empty document', '# only a comment\n\n'],
  ];
  for (const [label, source] of cases) {
    assert.throws(() => parsePolicyYaml(source), /Line \d+:/, label);
  }
});

test('validatePolicy accepts a valid policy and allows absent local-only .env', (t) => {
  const root = makePolicyRoot(t);
  const policy = validPolicy();
  policy.protected_paths.push('.env', '.env.*', '!.env.example');
  const result = validatePolicy(policy, root);
  assert.deepEqual(result.errors, []);
  assert.equal(result.ok, true);
});

test('validatePolicy rejects invalid versions, limits, and branch settings', (t) => {
  const root = makePolicyRoot(t);
  for (const mutate of [
    (p) => { delete p.version; },
    (p) => { p.version = 2; },
    (p) => { p.limits.concurrency = 0; },
    (p) => { p.limits.runtime_minutes = -1; },
    (p) => { p.limits.repair_attempts = -1; },
    (p) => { p.limits.repair_attempts = 1.5; },
    (p) => { p.branches.prefix = 'factory'; },
    (p) => { p.branches.prefix = ''; },
    (p) => { p.branches.base = ''; },
  ]) {
    const policy = validPolicy();
    mutate(policy);
    const result = validatePolicy(policy, root);
    assert.equal(result.ok, false);
    assert.ok(result.errors.length > 0);
  }
});

test('validatePolicy rejects missing required protected entries and absent concrete paths', (t) => {
  const root = makePolicyRoot(t);

  const missingRequired = validPolicy();
  missingRequired.protected_paths = missingRequired.protected_paths.filter((p) => p !== 'scripts/ci-static-gates.js');
  assert.equal(validatePolicy(missingRequired, root).ok, false);

  const absentConcrete = validPolicy();
  absentConcrete.protected_paths.push('missing-file.txt');
  const absentResult = validatePolicy(absentConcrete, root);
  assert.equal(absentResult.ok, false);
  assert.ok(absentResult.errors.some((e) => e.includes('missing-file.txt')));

  const rootMissingCi = makePolicyRoot(t);
  fs.rmSync(path.join(rootMissingCi, 'scripts', 'ci-static-gates.js'));
  const result = validatePolicy(validPolicy(), rootMissingCi);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.includes('scripts/ci-static-gates.js')));
});

test('validatePolicy rejects malformed task lists and verification sections', (t) => {
  const root = makePolicyRoot(t);
  for (const mutate of [
    (p) => { p.blocked_task_classes = []; },
    (p) => { p.blocked_task_classes = ['']; },
    (p) => { p.owner_approval_required = []; },
    (p) => { p.verification.local_required = []; },
    (p) => { p.verification.local_required_smoke = ['']; },
    (p) => { p.verification.github_required = []; },
    (p) => { p.verification.conditional = [{ when: 'x/**' }]; },
    (p) => { p.verification.conditional = [{ when: '', run: 'x' }]; },
    (p) => { p.verification.conditional = [{ when: 'x/**', run: '' }]; },
    (p) => { p.verification.conditional = ['x']; },
  ]) {
    const policy = validPolicy();
    mutate(policy);
    assert.equal(validatePolicy(policy, root).ok, false);
  }
});

test('normalizeRepoPath handles Windows separators and leading dot/slash noise', () => {
  assert.equal(normalizeRepoPath('sub\\dir\\file.txt'), 'sub/dir/file.txt');
  assert.equal(normalizeRepoPath('././sub/file.txt'), 'sub/file.txt');
  assert.equal(normalizeRepoPath('/sub/file.txt'), 'sub/file.txt');
});

test('gitignore matcher handles slashless basenames at any depth', () => {
  assert.equal(matchesGitignorePattern('.env', '.env'), true);
  assert.equal(matchesGitignorePattern('sub/dir/.env', '.env'), true);
  assert.equal(matchesGitignorePattern('.env.local', '.env'), false);
  assert.equal(matchesGitignorePattern('sub/.env.local', '.env.*'), true);
  assert.equal(matchesGitignorePattern('wa-bridge.db', 'wa-bridge.db*'), true);
  assert.equal(matchesGitignorePattern('nested/wa-bridge.db-wal', 'wa-bridge.db*'), true);
});

test('evaluateProtectedPaths applies ordered negation and last-match-wins', () => {
  const patterns = ['.env', '.env.*', '!.env.example'];
  assert.deepEqual(evaluateProtectedPaths(['.env.example', 'sub/.env.example'], patterns), []);
  assert.deepEqual(evaluateProtectedPaths(['.env.production'], patterns), [
    { path: '.env.production', matchedPattern: '.env.*' },
  ]);
  assert.deepEqual(evaluateProtectedPaths(['sub/.env'], patterns), [
    { path: 'sub/.env', matchedPattern: '.env' },
  ]);

  const reprotect = [...patterns, '.env.example'];
  assert.deepEqual(evaluateProtectedPaths(['.env.example'], reprotect), [
    { path: '.env.example', matchedPattern: '.env.example' },
  ]);
});

test('gitignore matcher handles root anchoring, directory recursion, and leading slash', () => {
  assert.equal(matchesGitignorePattern('scripts/review-eval.js', 'scripts/review-eval.js'), true);
  assert.equal(matchesGitignorePattern('nested/scripts/review-eval.js', 'scripts/review-eval.js'), false);
  assert.equal(matchesGitignorePattern('wa-bridge/main.go', 'wa-bridge/**'), true);
  assert.equal(matchesGitignorePattern('wa-bridge/a/b.go', 'wa-bridge/**'), true);
  assert.equal(matchesGitignorePattern('foo/wa-bridge/main.go', 'wa-bridge/**'), false);
  assert.equal(matchesGitignorePattern('wa-bridge-extra/main.go', 'wa-bridge/**'), false);
  assert.equal(matchesGitignorePattern('foo.txt', '/foo.txt'), true);
  assert.equal(matchesGitignorePattern('sub/foo.txt', '/foo.txt'), false);
});

test('gitignore matcher handles double-star, star, question mark, and regex escaping', () => {
  assert.equal(matchesGitignorePattern('a/b', 'a/**/b'), true);
  assert.equal(matchesGitignorePattern('a/x/b', 'a/**/b'), true);
  assert.equal(matchesGitignorePattern('a/x/y/b', 'a/**/b'), true);
  assert.equal(matchesGitignorePattern('x', '**/x'), true);
  assert.equal(matchesGitignorePattern('a/x', '**/x'), true);
  assert.equal(matchesGitignorePattern('a/b/x', '**/x'), true);
  assert.equal(matchesGitignorePattern('src/file.js', 'src/*.js'), true);
  assert.equal(matchesGitignorePattern('src/nested/file.js', 'src/*.js'), false);
  assert.equal(matchesGitignorePattern('file-a.js', 'file-?.js'), true);
  assert.equal(matchesGitignorePattern('file-ab.js', 'file-?.js'), false);
  assert.equal(matchesGitignorePattern('file+(x)[y]$.txt', 'file+(x)[y]$.txt'), true);
  assert.equal(matchesGitignorePattern('filexx.txt', 'file+(x)[y]$.txt'), false);
  assert.equal(matchesGitignorePattern('sub\\dir\\file.txt', 'sub/dir/file.txt'), true);
  assert.equal(matchesGitignorePattern('./sub/dir/file.txt', 'sub/dir/file.txt'), true);
});

test('matchConditionalGates returns matching files for triggered gates only', () => {
  const gates = [
    { when: 'wa-bridge/**', run: 'go test' },
    { when: 'lib/**', run: 'npm test' },
  ];
  assert.deepEqual(matchConditionalGates(['wa-bridge/main.go', 'README.md'], gates), [
    { when: 'wa-bridge/**', run: 'go test', matchedFiles: ['wa-bridge/main.go'] },
  ]);
});

test('getChangedFilesFromGit handles an empty diff cleanly', () => {
  assert.deepEqual(getChangedFilesFromGit(ROOT, 'HEAD', 'HEAD'), []);
});

test('evaluatePrPolicy passes factory branches touching normal files', (t) => {
  const root = makePolicyRoot(t);
  const result = evaluatePrPolicy({
    policy: validPolicy(),
    repoRoot: root,
    branch: 'factory/test',
    labels: [],
    changedFiles: ['lib/filters.js'],
    allowProtected: false,
  });
  assert.equal(result.ok, true);
  assert.equal(result.isFactoryPr, true);
  assert.deepEqual(result.violations, []);
});

test('evaluatePrPolicy fails unapproved protected edits and reports file plus pattern', (t) => {
  const root = makePolicyRoot(t);
  const policy = validPolicy();
  policy.protected_paths.push('.env', '.env.*', '!.env.example');
  const result = evaluatePrPolicy({
    policy,
    repoRoot: root,
    branch: 'factory/test',
    labels: ['factory:in-progress'],
    changedFiles: ['factory-policy.yaml', '.github/workflows/test.yml', 'scripts/check-factory-policy.js', 'sub/.env'],
    allowProtected: false,
  });
  assert.equal(result.ok, false);
  assert.deepEqual(result.protectedHits, [
    { path: 'factory-policy.yaml', matchedPattern: 'factory-policy.yaml' },
    { path: '.github/workflows/test.yml', matchedPattern: '.github/workflows/**' },
    { path: 'scripts/check-factory-policy.js', matchedPattern: 'scripts/check-factory-policy.js' },
    { path: 'sub/.env', matchedPattern: '.env' },
  ]);
  const text = result.violations.join('\n');
  assert.match(text, /factory-policy\.yaml \(matched: factory-policy\.yaml\)/);
  assert.match(text, /\.github\/workflows\/test\.yml \(matched: \.github\/workflows\/\*\*\)/);
  assert.match(text, /factory:protected-approved/);
  assert.match(text, /--allow-protected/);
});

test('evaluatePrPolicy approval paths and branch-label rules', (t) => {
  const root = makePolicyRoot(t);
  const base = {
    policy: validPolicy(),
    repoRoot: root,
    changedFiles: ['factory-policy.yaml'],
    allowProtected: false,
  };
  assert.equal(evaluatePrPolicy({ ...base, branch: 'factory/test', labels: ['factory:protected-approved'] }).ok, true);
  assert.equal(evaluatePrPolicy({ ...base, branch: 'factory/test', labels: [], allowProtected: true }).ok, true);

  const badBranch = evaluatePrPolicy({
    ...base,
    branch: 'bugfix/test',
    labels: ['factory:in-progress'],
    changedFiles: ['lib/filters.js'],
  });
  assert.equal(badBranch.ok, false);
  assert.equal(badBranch.branchValid, false);
  assert.match(badBranch.violations.join('\n'), /factory\//);

  const dependabot = evaluatePrPolicy({
    ...base,
    branch: 'dependabot/npm_and_yarn/eslint-10.16.0',
    labels: [],
    changedFiles: ['package.json', '.github/workflows/test.yml'],
  });
  assert.equal(dependabot.ok, true);
  assert.equal(dependabot.isFactoryPr, false);
  assert.deepEqual(dependabot.protectedHits, []);
});

test('evaluatePrPolicy fails closed when the policy itself is invalid', (t) => {
  const root = makePolicyRoot(t);
  const policy = validPolicy();
  policy.version = 2;
  const result = evaluatePrPolicy({
    policy,
    repoRoot: root,
    branch: 'factory/test',
    labels: [],
    changedFiles: [],
    allowProtected: false,
  });
  assert.equal(result.ok, false);
  assert.equal(result.policyValid, false);
  assert.ok(result.violations.length > 0);
});

test('CLI default validation exits zero and emits JSON', () => {
  const result = spawnPolicy(['--json']);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.policyValid, true);
});

test('CLI factory branch touching a normal file passes', () => {
  const result = spawnPolicy([
    '--pr-check',
    '--json',
    '--branch', 'factory/test',
    '--labels', 'factory:in-progress',
    '--changed-files', 'lib/filters.js',
  ]);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.isFactoryPr, true);
});

test('CLI factory branch protected edits fail with exact file and pattern', () => {
  for (const [file, pattern] of [
    ['factory-policy.yaml', 'factory-policy.yaml'],
    ['.github/workflows/test.yml', '.github/workflows/**'],
    ['scripts/check-factory-policy.js', 'scripts/check-factory-policy.js'],
    ['sub/.env', '.env'],
  ]) {
    const result = spawnPolicy([
      '--pr-check',
      '--json',
      '--branch', 'factory/test',
      '--changed-files', file,
    ]);
    assert.equal(result.status, 1, `${file} should fail`);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.ok, false);
    assert.deepEqual(parsed.protectedHits, [{ path: file, matchedPattern: pattern }]);
    const escapedFile = file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const escapedPattern = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    assert.match(parsed.violations.join('\n'), new RegExp(escapedFile));
    assert.match(parsed.violations.join('\n'), new RegExp(escapedPattern));
  }
});

test('CLI nested env examples are unprotected', () => {
  for (const file of ['.env.example', 'sub/.env.example']) {
    const result = spawnPolicy([
      '--pr-check',
      '--json',
      '--branch', 'factory/test',
      '--changed-files', file,
    ]);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal(JSON.parse(result.stdout).ok, true);
  }
});

test('CLI approvals allow owner-authorized protected edits', () => {
  for (const extra of [
    ['--labels', 'factory:protected-approved'],
    ['--allow-protected'],
  ]) {
    const result = spawnPolicy([
      '--pr-check',
      '--json',
      '--branch', 'factory/test',
      '--changed-files', 'factory-policy.yaml',
      ...extra,
    ]);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal(JSON.parse(result.stdout).protectedApproved, true);
  }
});

test('CLI rejects factory labels on non-factory branches and skips ordinary non-factory PRs', () => {
  const bad = spawnPolicy([
    '--pr-check',
    '--json',
    '--branch', 'bugfix/test',
    '--labels', 'factory:in-progress',
    '--changed-files', 'lib/filters.js',
  ]);
  assert.equal(bad.status, 1);
  assert.equal(JSON.parse(bad.stdout).branchValid, false);

  const dependabot = spawnPolicy([
    '--pr-check',
    '--json',
    '--branch', 'dependabot/npm_and_yarn/eslint-10.16.0',
    '--changed-files', 'package.json,.github/workflows/test.yml',
  ]);
  assert.equal(dependabot.status, 0, dependabot.stderr + dependabot.stdout);
  const parsed = JSON.parse(dependabot.stdout);
  assert.equal(parsed.isFactoryPr, false);
  assert.deepEqual(parsed.protectedHits, []);
});

test('CLI reports conditional gates triggered by changed files', () => {
  const result = spawnPolicy([
    '--pr-check',
    '--json',
    '--branch', 'factory/test',
    '--changed-files', 'wa-bridge/main.go',
  ]);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.conditionalGates.length, 1);
  assert.equal(parsed.conditionalGates[0].run, '(cd wa-bridge && go vet ./... && go test ./...)');
  assert.deepEqual(parsed.conditionalGates[0].matchedFiles, ['wa-bridge/main.go']);
});

test('CLI accepts explicitly empty labels and changed files', () => {
  const emptyLabels = spawnPolicy(
    [
      '--pr-check',
      '--json',
      '--branch', 'bugfix/no-factory-label',
      '--labels', '',
      '--changed-files', 'lib/filters.js',
    ],
    { PR_LABELS_JSON: '["factory:in-progress"]' }
  );
  assert.equal(emptyLabels.status, 0, emptyLabels.stderr + emptyLabels.stdout);
  assert.equal(JSON.parse(emptyLabels.stdout).isFactoryPr, false);

  for (const emptyArgs of [
    ['--changed-files', ''],
    ['--changed-files='],
  ]) {
    const result = spawnPolicy([
      '--pr-check',
      '--json',
      '--branch', 'factory/test',
      '--labels=factory:in-progress',
      '--base', 'not-a-real-base-ref',
      '--head', 'not-a-real-head-ref',
      ...emptyArgs,
    ]);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.ok, true);
    assert.deepEqual(parsed.protectedHits, []);
  }

  for (const labelArgs of [
    ['--labels', ''],
    ['--labels='],
  ]) {
    const result = spawnPolicy(
      [
        '--pr-check',
        '--json',
        '--branch', 'bugfix/no-factory-label',
        '--changed-files', 'lib/filters.js',
        ...labelArgs,
      ],
      { PR_LABELS_JSON: '["factory:in-progress"]' }
    );
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal(JSON.parse(result.stdout).isFactoryPr, false);
  }
});

test('CLI uses GitHub environment fallbacks', () => {
  const result = spawnPolicy(
    ['--pr-check', '--json', '--changed-files', 'lib/filters.js'],
    {
      GITHUB_HEAD_REF: 'factory/env-test',
      PR_LABELS_JSON: '["factory:in-progress"]',
    }
  );
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.branch, 'factory/env-test');
  assert.equal(parsed.isFactoryPr, true);
});

test('CLI fails closed on unknown flags, missing values, and invalid JSON labels', () => {
  for (const args of [
    ['--pr-check', '--wat'],
    ['--pr-check', '--branch'],
    ['--pr-check', '--labels-json', '{bad json}'],
  ]) {
    const result = spawnPolicy([...args, '--json']);
    assert.equal(result.status, 1);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.ok, false);
  }
});

function git(repoRoot, args) {
  const result = spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8' });
  assert.equal(result.status, 0, `git ${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
  return result.stdout.trim();
}

function writePolicyYaml(root, extraProtected = []) {
  const entries = [...new Set([...REQUIRED_PROTECTED, ...extraProtected])];
  const lines = [
    'version: 1',
    'limits:',
    '  concurrency: 2',
    '  repair_attempts: 2',
    '  runtime_minutes: 45',
    'branches:',
    '  prefix: "factory/"',
    '  base: "main"',
    'protected_paths:',
    ...entries.map((entry) => `  - "${entry.replace(/"/g, '\\"')}"`),
    'blocked_task_classes:',
    '  - "direct pushes to main"',
    'owner_approval_required:',
    '  - "edits to protected_paths"',
    'verification:',
    '  local_required:',
    '    - "npm run check"',
    '  local_required_smoke:',
    '    - "node scripts/review-eval.js --llm dry --mode all"',
    '  github_required:',
    '    - "ci-gate"',
    '  conditional:',
    '    - when: "wa-bridge/**"',
    '      run: "npm test"',
    '',
  ];
  fs.writeFileSync(path.join(root, 'factory-policy.yaml'), lines.join('\n'));
}

function makeGitPolicyRepo(t, extraFiles = [], extraProtected = []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-policy-git-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  git(root, ['init', '-b', 'main']);
  git(root, ['config', 'user.name', 'Factory Test']);
  git(root, ['config', 'user.email', 'factory@example.invalid']);
  for (const rel of [
    'factory-policy.yaml',
    'AGENTS.md',
    'PRODUCT.md',
    'ARCHITECTURE.md',
    'scripts/ci-static-gates.js',
    'scripts/check-factory-policy.js',
    'scripts/check-factory-policy.test.js',
    ...extraFiles,
  ]) {
    writeFixture(root, rel);
  }
  writePolicyYaml(root, extraProtected);
  git(root, ['add', '-A']);
  git(root, ['commit', '-m', 'initial']);
  return root;
}

function prArgs(root, base, head, extra = []) {
  return [
    '--pr-check',
    '--json',
    '--repo-root', root,
    '--branch', 'factory/test',
    '--labels', 'factory:in-progress',
    '--base', base,
    '--head', head,
    '--policy-ref', base,
    '--head-policy-ref', head,
    ...extra,
  ];
}

test('validatePolicy rejects self-negation, traversal, and missing git-tree files without disk', (t) => {
  const root = makePolicyRoot(t);
  for (const negation of ['!**', '!factory-policy.yaml']) {
    const policy = validPolicy();
    policy.protected_paths.push(negation);
    const result = validatePolicy(policy, root);
    assert.equal(result.ok, false);
    assert.match(result.errors.join('\n'), /does not effectively protect required path/);
  }

  const traversal = validPolicy();
  traversal.protected_paths.push('../secret.txt');
  const traversalResult = validatePolicy(traversal, root);
  assert.equal(traversalResult.ok, false);
  assert.match(traversalResult.errors.join('\n'), /must not contain path traversal/);

  const existingFiles = new Set([
    'factory-policy.yaml',
    'AGENTS.md',
    'PRODUCT.md',
    'ARCHITECTURE.md',
    'scripts/ci-static-gates.js',
    'scripts/check-factory-policy.js',
    'scripts/check-factory-policy.test.js',
  ]);
  assert.equal(validatePolicy(validPolicy(), root, { existingFiles, checkDisk: false }).ok, true);
  existingFiles.delete('AGENTS.md');
  const missingTree = validatePolicy(validPolicy(), root, { existingFiles, checkDisk: false });
  assert.equal(missingTree.ok, false);
  assert.match(missingTree.errors.join('\n'), /AGENTS\.md/);
});

test('trusted base policy catches protected file removed from head policy', (t) => {
  const root = makeGitPolicyRepo(t, ['README.md'], ['README.md']);
  const base = git(root, ['rev-parse', 'main']);
  git(root, ['checkout', '-b', 'factory/test']);
  fs.writeFileSync(path.join(root, 'README.md'), 'weakened\n');
  writePolicyYaml(root);
  git(root, ['add', '-A']);
  git(root, ['commit', '-m', 'drop readme protection']);
  const head = git(root, ['rev-parse', 'HEAD']);

  const result = spawnPolicy(prArgs(root, base, head));
  assert.equal(result.status, 1, result.stderr + result.stdout);
  const parsed = JSON.parse(result.stdout);
  assert.ok(parsed.protectedHits.some((hit) => hit.path === 'README.md' && hit.matchedPattern === 'README.md'));
});

test('head policy self-negation or deletion fails closed in git-object mode', (t) => {
  for (const mode of ['negate', 'negate-self', 'delete']) {
    const root = makeGitPolicyRepo(t);
    const base = git(root, ['rev-parse', 'main']);
    git(root, ['checkout', '-b', 'factory/test']);
    if (mode === 'negate') writePolicyYaml(root, ['!**']);
    else if (mode === 'negate-self') writePolicyYaml(root, ['!factory-policy.yaml']);
    else fs.rmSync(path.join(root, 'factory-policy.yaml'));
    git(root, ['add', '-A']);
    git(root, ['commit', '-m', mode]);
    const head = git(root, ['rev-parse', 'HEAD']);
    const result = spawnPolicy(prArgs(root, base, head));
    assert.equal(result.status, 1, `${mode}\n${result.stderr}${result.stdout}`);
    const parsed = JSON.parse(result.stdout);
    assert.match(parsed.violations.join('\n'), /invalid factory policy/);
  }
});

test('head policy validates new protected files from git tree while worktree remains on main', (t) => {
  const root = makeGitPolicyRepo(t);
  const base = git(root, ['rev-parse', 'main']);
  git(root, ['checkout', '-b', 'factory/zero-checkout']);
  writeFixture(root, 'new-sensitive.txt');
  writePolicyYaml(root, ['new-sensitive.txt']);
  git(root, ['add', '-A']);
  git(root, ['commit', '-m', 'protect new sensitive file']);
  const head = git(root, ['rev-parse', 'HEAD']);
  git(root, ['checkout', 'main']);
  assert.equal(fs.existsSync(path.join(root, 'new-sensitive.txt')), false);

  const result = spawnPolicy(prArgs(root, base, head, ['--branch', 'factory/zero-checkout']));
  assert.equal(result.status, 1, result.stderr + result.stdout);
  const parsed = JSON.parse(result.stdout);
  assert.ok(parsed.protectedHits.some((hit) => hit.path === 'new-sensitive.txt'));

  const approved = spawnPolicy(prArgs(root, base, head, ['--branch', 'factory/zero-checkout', '--allow-protected']));
  assert.equal(approved.status, 0, approved.stderr + approved.stdout);
});

test('parseLabelEventsJson accepts flat arrays and slurp pages but rejects malformed shapes', () => {
  const ownerEvent = { event: 'labeled', label: { name: 'factory:protected-approved' }, actor: { login: 'owner' } };
  assert.deepEqual(parseLabelEventsJson(JSON.stringify([ownerEvent])), [ownerEvent]);
  assert.deepEqual(parseLabelEventsJson(JSON.stringify([[ownerEvent], []])), [ownerEvent]);
  assert.deepEqual(parseLabelEventsJson('[]'), []);
  for (const bad of ['', '{}', 'null', '[[[{}]]]', '[1]', '[[1]]']) {
    assert.throws(() => parseLabelEventsJson(bad), undefined, bad || '<empty>');
  }
});

test('verifyProtectedApprovalFromEvents enforces active repository-owner labeled event', () => {
  const labelEvent = (event, login) => ({
    event,
    label: { name: 'factory:protected-approved' },
    actor: { login },
  });
  const labels = ['factory:protected-approved'];
  assert.deepEqual(verifyProtectedApprovalFromEvents([], [labelEvent('labeled', 'owner')], 'owner'), {
    approved: false,
    actor: null,
    reason: null,
  });
  assert.deepEqual(verifyProtectedApprovalFromEvents(labels, null, ''), {
    approved: true,
    actor: null,
    reason: null,
  });
  assert.equal(verifyProtectedApprovalFromEvents(labels, [labelEvent('labeled', 'owner')], 'owner').approved, true);
  assert.equal(verifyProtectedApprovalFromEvents(labels, [labelEvent('labeled', 'OWNER')], 'owner').approved, true);

  const bot = verifyProtectedApprovalFromEvents(labels, [labelEvent('labeled', 'bot')], 'owner');
  assert.equal(bot.approved, false);
  assert.equal(bot.actor, 'bot');
  assert.match(bot.reason, /applied by bot.*owner/);

  const unlabeled = verifyProtectedApprovalFromEvents(labels, [labelEvent('labeled', 'owner'), labelEvent('unlabeled', 'owner')], 'owner');
  assert.equal(unlabeled.approved, false);
  assert.match(unlabeled.reason, /none was found/);

  const relabeledByBot = verifyProtectedApprovalFromEvents(
    labels,
    [labelEvent('labeled', 'owner'), labelEvent('unlabeled', 'owner'), labelEvent('labeled', 'bot')],
    'owner'
  );
  assert.equal(relabeledByBot.approved, false);
  assert.equal(relabeledByBot.actor, 'bot');

  const missing = verifyProtectedApprovalFromEvents(labels, null, 'owner');
  assert.equal(missing.approved, false);
  assert.match(missing.reason, /label events are required/);
});

test('CLI verifies owner label events from JSON and file inputs', (t) => {
  const event = (name, login) => ({ event: name, label: { name: 'factory:protected-approved' }, actor: { login } });
  const baseArgs = [
    '--pr-check',
    '--json',
    '--branch', 'factory/test',
    '--labels', 'factory:protected-approved',
    '--changed-files', 'factory-policy.yaml',
    '--repo-owner', 'RepoOwner',
  ];
  const ownerEvents = JSON.stringify([event('labeled', 'repoowner')]);
  const inlinePass = spawnPolicy([...baseArgs, '--label-events-json', ownerEvents]);
  assert.equal(inlinePass.status, 0, inlinePass.stderr + inlinePass.stdout);
  assert.equal(JSON.parse(inlinePass.stdout).protectedApproved, true);

  const eventsFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'factory-events-')), 'events.json');
  t.after(() => fs.rmSync(path.dirname(eventsFile), { recursive: true, force: true }));
  fs.writeFileSync(eventsFile, JSON.stringify([[event('labeled', 'RepoOwner')]]));
  const filePass = spawnPolicy([...baseArgs, '--label-events-file', eventsFile]);
  assert.equal(filePass.status, 0, filePass.stderr + filePass.stdout);

  const failures = [
    ['non-owner actor', [event('labeled', 'bot')], /applied by bot/],
    ['owner unlabeled', [event('labeled', 'RepoOwner'), event('unlabeled', 'RepoOwner')], /none was found/],
    ['non-owner relabeled', [event('labeled', 'RepoOwner'), event('unlabeled', 'RepoOwner'), event('labeled', 'bot')], /applied by bot/],
  ];
  for (const [label, events, pattern] of failures) {
    const result = spawnPolicy([...baseArgs, '--label-events-json', JSON.stringify(events)]);
    assert.equal(result.status, 1, label);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.protectedApproved, false);
    assert.match(parsed.violations.join('\n'), pattern);
  }

  const missing = spawnPolicy(baseArgs);
  assert.equal(missing.status, 1);
  assert.match(JSON.parse(missing.stdout).violations.join('\n'), /label events are required/);

  const both = spawnPolicy([...baseArgs, '--label-events-json', '[]', '--label-events-file', eventsFile]);
  assert.equal(both.status, 1);
  assert.match(JSON.parse(both.stdout).violations.join('\n'), /cannot be used together/);
});

test('git diff with --no-renames reports both sides of a rename and CLI flags protected deletion', (t) => {
  const root = makeGitPolicyRepo(t);
  const base = git(root, ['rev-parse', 'main']);
  git(root, ['checkout', '-b', 'factory/rename']);
  git(root, ['mv', 'AGENTS.md', 'notes.md']);
  git(root, ['commit', '-m', 'rename agents']);
  const head = git(root, ['rev-parse', 'HEAD']);
  assert.deepEqual(getChangedFilesFromGit(root, base, head), ['AGENTS.md', 'notes.md']);
  git(root, ['checkout', 'main']);

  const result = spawnPolicy([
    '--pr-check',
    '--json',
    '--repo-root', root,
    '--branch', 'factory/rename',
    '--labels', 'factory:in-progress',
    '--base', base,
    '--head', head,
    '--policy-ref', base,
  ]);
  assert.equal(result.status, 1, result.stderr + result.stdout);
  const parsed = JSON.parse(result.stdout);
  assert.ok(parsed.protectedHits.some((hit) => hit.path === 'AGENTS.md'));
});

test('CLI fails closed when changed files and both git refs are unavailable', () => {
  for (const extra of [[], ['--base', 'abc'], ['--head', 'def']]) {
    const result = spawnPolicy(['--pr-check', '--json', '--branch', 'factory/test', ...extra]);
    assert.equal(result.status, 1);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.branch, 'factory/test');
    assert.match(parsed.violations.join('\n'), /requires either --changed-files or both --base and --head/);
  }
});

test('parsePolicyYaml rejects malformed colon-bearing plain scalars but allows URLs', () => {
  for (const source of ['run: go vet: ./...\n', 'note: trailing:\n']) {
    assert.throws(() => parsePolicyYaml(source), /Line \d+:/);
  }
  assert.equal(parsePolicyYaml('url: https://example.com\n').url, 'https://example.com');
});

test('gitignore matcher keeps double-star segment semantics and directory contents strict', () => {
  assert.equal(matchesGitignorePattern('dir/foo', 'dir/foo/'), false);
  assert.equal(matchesGitignorePattern('dir/foo/a.txt', 'dir/foo/'), true);
  assert.equal(matchesGitignorePattern('dir/foo/sub/b.txt', 'dir/foo/'), true);
  assert.equal(matchesGitignorePattern('a/x/b', 'a**b'), false);
  assert.equal(matchesGitignorePattern('axb', 'a**b'), true);
  assert.equal(matchesGitignorePattern('a/x/b', 'a**/b'), false);
  assert.equal(matchesGitignorePattern('a/x/b', 'a/**b'), false);
});

test('inline option-like branch values parse while option-like git refs fail closed', () => {
  const parsedArgs = parseCliArgs(['--branch=--weird']);
  assert.equal(parsedArgs.branch, '--weird');

  for (const args of [
    ['--pr-check', '--json', '--branch', 'factory/test', '--base=-foo', '--head=abc'],
    ['--pr-check', '--json', '--branch', 'factory/test', '--base=abc', '--head=-bar'],
    ['--pr-check', '--json', '--branch', 'factory/test', '--changed-files', 'lib/x.js', '--policy-ref=-baz'],
  ]) {
    const result = spawnPolicy(args);
    assert.equal(result.status, 1, args.join(' '));
    assert.match(JSON.parse(result.stdout).violations.join('\n'), /git ref must not start with '-'/);
  }
});

function gitWithInput(repoRoot, args, input) {
  const result = spawnSync('git', args, { cwd: repoRoot, input, encoding: 'utf8' });
  assert.equal(result.status, 0, `git ${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
  return result.stdout;
}

test('git -z output preserves special filenames (backslash, quote, newline, spaces) and CLI flags all under .github/workflows/**', (t) => {
  const root = makeGitPolicyRepo(t);
  const base = git(root, ['rev-parse', 'main']);
  const blob = gitWithInput(root, ['hash-object', '-w', '--stdin'], 'name: evil\n').trim();

  const specialNames = [
    'evil\\backslash.yml',
    'evil"quote.yml',
    'evil\nnewline.yml',
    ' space.yml ',
  ];
  const workflowsTreeInput = specialNames
    .map((name) => `100644 blob ${blob}\t${name}\0`)
    .join('');
  const workflowsTree = gitWithInput(root, ['mktree', '-z'], workflowsTreeInput).trim();
  const dotGithubTree = gitWithInput(root, ['mktree', '-z'], `040000 tree ${workflowsTree}\tworkflows\0`).trim();
  const baseTreeEntries = gitWithInput(root, ['ls-tree', '-z', base], undefined);
  const headTree = gitWithInput(
    root,
    ['mktree', '-z'],
    `${baseTreeEntries}040000 tree ${dotGithubTree}\t.github\0`
  ).trim();
  const head = gitWithInput(root, ['commit-tree', headTree, '-p', base, '-m', 'add special workflow files'], undefined).trim();

  const expectedPaths = specialNames.map((name) => `.github/workflows/${name}`);
  const changed = getChangedFilesFromGit(root, base, head);
  assert.deepEqual([...changed].sort(), [...expectedPaths].sort());

  assert.equal(normalizeRepoPath('.github/workflows/evil\\backslash.yml', { rawPosix: true }), '.github/workflows/evil\\backslash.yml');
  assert.equal(matchesGitignorePattern('.github/workflows/evil\\backslash.yml', '.github/workflows/*.yml', { rawPosixPaths: true }), true);
  assert.deepEqual(
    evaluateProtectedPaths(['.github/workflows/evil\\backslash.yml'], ['.github/workflows/*.yml'], { rawPosixPaths: true }),
    [{ path: '.github/workflows/evil\\backslash.yml', matchedPattern: '.github/workflows/*.yml' }]
  );
  assert.equal(matchesGitignorePattern('.github/workflows/evil\nnewline.yml', '.github/workflows/**'), true);
  assert.equal(matchesGitignorePattern('a/x\ny/b', 'a/**/b'), true);
  assert.equal(matchesGitignorePattern('dir\nname/file.txt', '**/file.txt'), true);
  assert.equal(matchesGitignorePattern('line1\nline2', '**'), true);

  const result = spawnPolicy(prArgs(root, base, head));
  assert.equal(result.status, 1, result.stderr + result.stdout);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.ok, false);
  const hitMap = new Map(parsed.protectedHits.map((hit) => [hit.path, hit.matchedPattern]));
  for (const expected of expectedPaths) {
    assert.equal(hitMap.get(expected), '.github/workflows/**', `expected ${JSON.stringify(expected)} to match .github/workflows/**`);
  }
});

test('parseCheckRunsJson accepts response object, slurp pages, and flat arrays while rejecting invalid inputs', () => {
  const run1 = { id: 1, name: 'factory-policy', status: 'completed', conclusion: 'success' };
  const run2 = { id: 2, name: 'factory-policy', status: 'completed', conclusion: 'failure' };
  assert.deepEqual(parseCheckRunsJson(JSON.stringify({ total_count: 1, check_runs: [run1] })), [run1]);
  assert.deepEqual(
    parseCheckRunsJson(JSON.stringify([{ total_count: 2, check_runs: [run1] }, { total_count: 2, check_runs: [run2] }])),
    [run1, run2]
  );
  assert.deepEqual(parseCheckRunsJson(JSON.stringify([run1, run2])), [run1, run2]);
  assert.deepEqual(parseCheckRunsJson('[]'), []);

  for (const bad of [
    '',
    '{}',
    'null',
    '123',
    '[1]',
    '[[{}]]',
    '{"check_runs":[1]}',
    '[{"check_runs":"bad"}]',
    '[{"check_runs":[null]}]',
  ]) {
    assert.throws(() => parseCheckRunsJson(bad), undefined, bad || '<empty>');
  }
});

test('verifyProtectedApprovalFromEvents and CLI bind factory:protected-approved strictly to the evaluated head commit', (t) => {
  const ownerEvent = {
    event: 'labeled',
    label: { name: 'factory:protected-approved' },
    actor: { login: 'KLHA829' },
  };
  const ownerEventsJson = JSON.stringify([ownerEvent]);
  const labels = ['factory:protected-approved'];
  const checkRun = (overrides) => ({
    id: 100,
    name: 'factory-policy',
    head_sha: 'headB',
    status: 'completed',
    conclusion: 'success',
    completed_at: '2026-12-01T10:00:00Z',
    app: { slug: 'github-actions' },
    ...overrides,
  });

  // Unit assertions
  assert.equal(
    verifyProtectedApprovalFromEvents(labels, [ownerEvent], 'KLHA829', {
      eventAction: 'labeled',
      eventLabel: 'factory:protected-approved',
      eventSender: 'klha829',
      headSha: 'headA',
      liveHeadSha: 'headA',
    }).approved,
    true
  );

  for (const action of ['synchronize', 'opened', 'reopened']) {
    const res = verifyProtectedApprovalFromEvents(labels, [ownerEvent], 'KLHA829', {
      eventAction: action,
      eventLabel: '',
      eventSender: 'KLHA829',
      headSha: 'headB',
      liveHeadSha: 'headB',
      checkRuns: [checkRun({ head_sha: 'headB', conclusion: 'success' })],
    });
    assert.equal(res.approved, false, action);
    assert.match(res.reason, new RegExp(`not bound to this ${action} head commit \\(headB\\)`));
  }

  const stale = verifyProtectedApprovalFromEvents(labels, [ownerEvent], 'KLHA829', {
    eventAction: 'labeled',
    eventLabel: 'factory:protected-approved',
    eventSender: 'KLHA829',
    headSha: 'headA',
    liveHeadSha: 'headB',
  });
  assert.equal(stale.approved, false);
  assert.match(stale.reason, /PR head moved from headA to headB/);

  const wrongSender = verifyProtectedApprovalFromEvents(labels, [ownerEvent], 'KLHA829', {
    eventAction: 'labeled',
    eventLabel: 'factory:protected-approved',
    eventSender: 'worker-bot',
    headSha: 'headA',
    liveHeadSha: 'headA',
  });
  assert.equal(wrongSender.approved, false);
  assert.match(wrongSender.reason, /sender worker-bot does not match repository owner KLHA829/);

  const unknownAction = verifyProtectedApprovalFromEvents(labels, [ownerEvent], 'KLHA829', {
    eventAction: 'edited',
    eventLabel: '',
    eventSender: 'KLHA829',
    headSha: 'headB',
    liveHeadSha: 'headB',
    checkRuns: [checkRun()],
  });
  assert.equal(unknownAction.approved, false);
  assert.match(unknownAction.reason, /unsupported pull_request_target action/);

  // Tie-breaking: newer failure overrides older success; higher numeric id wins on equal timestamp
  assert.equal(
    verifyProtectedApprovalFromEvents(labels, [ownerEvent], 'KLHA829', {
      eventAction: 'labeled',
      eventLabel: 'factory:ready-to-merge',
      eventSender: 'KLHA829',
      headSha: 'headB',
      liveHeadSha: 'headB',
      checkRuns: [
        checkRun({ id: 10, conclusion: 'success', completed_at: '2026-12-01T10:00:00Z' }),
        checkRun({ id: 11, conclusion: 'failure', completed_at: '2026-12-01T10:05:00Z' }),
      ],
    }).approved,
    false
  );
  assert.equal(
    verifyProtectedApprovalFromEvents(labels, [ownerEvent], 'KLHA829', {
      eventAction: 'labeled',
      eventLabel: 'factory:ready-to-merge',
      eventSender: 'KLHA829',
      headSha: 'headB',
      liveHeadSha: 'headB',
      checkRuns: [
        checkRun({ id: 10, conclusion: 'failure', completed_at: '2026-12-01T10:05:00Z' }),
        checkRun({ id: 11, conclusion: 'success', completed_at: '2026-12-01T10:05:00Z' }),
      ],
    }).approved,
    true
  );

  // CLI end-to-end assertions
  const cliBase = [
    '--pr-check',
    '--json',
    '--branch=factory/test',
    '--changed-files=factory-policy.yaml',
    '--labels-json=["factory:protected-approved"]',
    '--repo-owner=KLHA829',
    `--label-events-json=${ownerEventsJson}`,
  ];

  // Owner labels head A -> PASS
  const labelPass = spawnPolicy([
    ...cliBase,
    '--head=headA',
    '--live-head-sha=headA',
    '--event-action=labeled',
    '--event-label=factory:protected-approved',
    '--event-sender=KLHA829',
  ]);
  assert.equal(labelPass.status, 0, labelPass.stderr + labelPass.stdout);
  assert.equal(JSON.parse(labelPass.stdout).protectedApproved, true);

  // synchronize, opened, reopened on head B with persisted owner label -> FAIL
  for (const action of ['synchronize', 'opened', 'reopened']) {
    const res = spawnPolicy([
      ...cliBase,
      '--head=headB',
      '--live-head-sha=headB',
      `--event-action=${action}`,
      '--event-label=',
      '--event-sender=KLHA829',
    ]);
    assert.equal(res.status, 1, `${action} should fail`);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.protectedApproved, false);
    assert.match(parsed.violations.join('\n'), new RegExp(`not bound to this ${action} head commit`));
  }

  // Unrelated label when latest check-run on headB is failure or missing -> FAIL
  for (const [desc, runsPayload] of [
    ['missing check-runs', '[]'],
    ['latest check-run failure', JSON.stringify([{ check_runs: [checkRun({ conclusion: 'failure' })] }])],
    ['only check-run on old headA', JSON.stringify([{ check_runs: [checkRun({ head_sha: 'headA', conclusion: 'success' })] }])],
    ['in_progress check-run only', JSON.stringify([{ check_runs: [checkRun({ status: 'in_progress', conclusion: null })] }])],
    ['spoofed non-github-actions app', JSON.stringify([{ check_runs: [checkRun({ app: { slug: 'evil-app' } })] }])],
  ]) {
    const res = spawnPolicy([
      ...cliBase,
      '--head=headB',
      '--live-head-sha=headB',
      '--event-action=labeled',
      '--event-label=factory:ready-to-merge',
      '--event-sender=KLHA829',
      `--check-runs-json=${runsPayload}`,
    ]);
    assert.equal(res.status, 1, `${desc} should fail`);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.protectedApproved, false);
    assert.match(parsed.violations.join('\n'), /no prior passing factory-policy approval check exists/);
  }

  // Unrelated label with passing github-actions check-run on headB via --check-runs-file -> PASS
  const checkRunsFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'factory-checks-')), 'checks.json');
  t.after(() => fs.rmSync(path.dirname(checkRunsFile), { recursive: true, force: true }));
  fs.writeFileSync(
    checkRunsFile,
    JSON.stringify([
      {
        total_count: 2,
        check_runs: [
          checkRun({ id: 1, conclusion: 'failure', completed_at: '2026-12-01T10:00:00Z' }),
          checkRun({ id: 2, conclusion: 'success', completed_at: '2026-12-01T10:05:00Z' }),
        ],
      },
    ])
  );
  const unrelatedPass = spawnPolicy([
    ...cliBase,
    '--head=headB',
    '--live-head-sha=headB',
    '--event-action=labeled',
    '--event-label=factory:ready-to-merge',
    '--event-sender=KLHA829',
    `--check-runs-file=${checkRunsFile}`,
  ]);
  assert.equal(unrelatedPass.status, 0, unrelatedPass.stderr + unrelatedPass.stdout);
  assert.equal(JSON.parse(unrelatedPass.stdout).protectedApproved, true);

  // Stale head -> FAIL even on labeled factory:protected-approved
  const staleCli = spawnPolicy([
    ...cliBase,
    '--head=headA',
    '--live-head-sha=headB',
    '--event-action=labeled',
    '--event-label=factory:protected-approved',
    '--event-sender=KLHA829',
  ]);
  assert.equal(staleCli.status, 1);
  assert.match(JSON.parse(staleCli.stdout).violations.join('\n'), /PR head moved from headA to headB/);

  // Non-owner eventSender -> FAIL
  const badSenderCli = spawnPolicy([
    ...cliBase,
    '--head=headA',
    '--live-head-sha=headA',
    '--event-action=labeled',
    '--event-label=factory:protected-approved',
    '--event-sender=some-worker',
  ]);
  assert.equal(badSenderCli.status, 1);
  assert.match(JSON.parse(badSenderCli.stdout).violations.join('\n'), /does not match repository owner KLHA829/);

  // --check-runs-json and --check-runs-file together -> FAIL
  const bothChecks = spawnPolicy([
    ...cliBase,
    '--check-runs-json=[]',
    `--check-runs-file=${checkRunsFile}`,
  ]);
  assert.equal(bothChecks.status, 1);
  assert.match(JSON.parse(bothChecks.stdout).violations.join('\n'), /cannot be used together/);
});

test('true gitignore ancestor-directory protection semantics match git check-ignore', (t) => {
  const patterns = ['.env', '.env.*', '!.env.example', 'models/sub', 'dir/foo/'];
  const expected = [
    ['sub/.env/secret', '.env'],
    ['sub/.env.local/secret', '.env.*'],
    ['sub/.env/.env.example', '.env'],
    ['sub/.env.example', null],
    ['sub/.env.example/secret', null],
    ['models/sub/weights.pt', 'models/sub'],
    ['dir/foo', null],
    ['dir/foo/a.txt', 'dir/foo/'],
  ];

  for (const [filePath, expectedPattern] of expected) {
    const hits = evaluateProtectedPaths([filePath], patterns);
    if (expectedPattern === null) {
      assert.deepEqual(hits, [], `${filePath} should be unprotected`);
    } else {
      assert.deepEqual(hits, [{ path: filePath, matchedPattern: expectedPattern }], `${filePath} should match ${expectedPattern}`);
    }
  }

  assert.equal(matchesGitignorePattern('sub/.env/secret', '.env'), true);
  assert.equal(matchesGitignorePattern('models/sub/weights.pt', 'models/sub'), true);
  assert.equal(matchesGitignorePattern('dir/foo', 'dir/foo/'), false);
  assert.equal(matchesGitignorePattern('dir/foo/a.txt', 'dir/foo/'), true);

  // Cross-check every case against real `git check-ignore` in a temp git repo
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-gitignore-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  git(root, ['init', '-b', 'main']);
  fs.writeFileSync(path.join(root, '.gitignore'), `${patterns.join('\n')}\n`);

  for (const [filePath, expectedPattern] of expected) {
    const topEntry = filePath.split('/')[0];
    fs.rmSync(path.join(root, topEntry), { recursive: true, force: true });
    writeFixture(root, filePath);
    const res = spawnSync('git', ['check-ignore', '--no-index', '-q', filePath], { cwd: root });
    const gitIgnored = res.status === 0;
    assert.equal(
      gitIgnored,
      expectedPattern !== null,
      `git check-ignore mismatch for ${filePath}: git=${gitIgnored}, expected=${expectedPattern !== null}`
    );
  }
});

test('parsePolicyYaml rejects __proto__ mapping keys at top-level, nested, and sequence mappings', () => {
  const cases = [
    ['single top-level __proto__', '__proto__: 1\n'],
    ['duplicate top-level __proto__', '__proto__: 1\n__proto__: 2\n'],
    ['nested __proto__', 'limits:\n  __proto__: 1\n'],
    ['sequence mapping first key __proto__', 'conditional:\n  - __proto__: 1\n    run: x\n'],
    ['sequence mapping subsequent key __proto__', 'conditional:\n  - when: a\n    __proto__: 1\n'],
  ];
  for (const [label, source] of cases) {
    assert.throws(() => parsePolicyYaml(source), /Line \d+:.*__proto__/, label);
  }
});
