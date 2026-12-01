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
  normalizeRepoPath,
  matchesGitignorePattern,
  evaluateProtectedPaths,
  matchConditionalGates,
  evaluatePrPolicy,
  getChangedFilesFromGit,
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
