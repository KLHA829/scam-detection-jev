'use strict';

const { it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const readRepo = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

function listLibJs(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return listLibJs(full);
    return entry.name.endsWith('.js') && !entry.name.endsWith('.test.js') ? [full] : [];
  });
}

const files = [
  'whatsapp-bot.js',
  ...fs.readdirSync(ROOT)
    .filter((n) => n.endsWith('.py') && !n.startsWith('test_'))
    .sort(),
  'stub-jevlike.js',
  'scripts/download_pii_mask_ckpt.sh',
  ...listLibJs(__dirname).map((full) => path.relative(ROOT, full).split(path.sep).join('/')),
  ...fs.readdirSync(path.join(ROOT, 'wa-bridge'))
    .filter((n) => n.endsWith('.go') && !n.endsWith('_test.go'))
    .map((n) => 'wa-bridge/' + n),
];

// Eval/internal toggles not exposed in .env.example or README.md.
// HF_HOME and HF_HUB_CACHE are standard Hugging Face Hub cache env vars read in onnx_cache.py.
const LAB_ONLY = new Set(['GOMEMLIMIT', 'HF_HOME', 'HF_HUB_CACHE']);

function envReads(source) {
  const patterns = [
    /\b(?:process\.)?env\.([A-Z][A-Z0-9_]*)/g,
    /\b(?:process\.)?env\[\s*['"]([A-Z][A-Z0-9_]*)['"]\s*\]/g,
    /os\.environ(?:\.get\(\s*|\[\s*)['"]([A-Z][A-Z0-9_]*)['"]/g,
    /(?:env_str|env_int|envFlag|envNumber|envInt|envOr|positiveEnvNumber)\(\s*(?:\w+\s*,\s*)?['"]([A-Z][A-Z0-9_]*)['"]/g,
    /\$\{([A-Z][A-Z0-9_]*):-/g,
    /os\.(?:Getenv|LookupEnv)\(\s*"([A-Z][A-Z0-9_]*)"\s*\)/g,
  ];
  return [...new Set(patterns.flatMap((pattern) =>
    [...source.matchAll(pattern)].map((match) => match[1])))].sort();
}

it('finds direct, aliased, helper and shell environment reads', () => {
  assert.deepEqual(envReads(`
    process.env.DIRECT; env.ALIASED; env['BRACKET']; process.env["INDEXED"];
    os.environ.get("PYTHON"); os.environ['PYTHON_INDEXED'];
    envNumber(merged, 'HELPER', 1); env_str("WORKER", "fallback");
    envNumber(
      env, 'MULTILINE', 1);
    \${SHELL:-default}
    os.Getenv("GO_ENV"); os.LookupEnv("GO_LOOKUP"); envOr("GO_HELPER", "fallback");
    positiveEnvNumber(env, 'TIMEOUT_MS', 1000);
  `), ['ALIASED', 'BRACKET', 'DIRECT', 'GO_ENV', 'GO_HELPER', 'GO_LOOKUP', 'HELPER', 'INDEXED',
    'MULTILINE', 'PYTHON', 'PYTHON_INDEXED', 'SHELL', 'TIMEOUT_MS', 'WORKER']);
  assert.deepEqual(envReads(''), []);
  assert.deepEqual(envReads('const NOT_AN_ENV = "UNRELATED";'), []);
});

const settings = [...new Set(files.flatMap((file) => envReads(readRepo(file))))]
  .filter((name) => !LAB_ONLY.has(name)).sort();

for (const file of ['.env.example', 'README.md']) {
  it(`${file} documents every runtime/setup environment setting`, () => {
    const source = readRepo(file);
    const missing = settings.filter((name) => {
      const entry = file === '.env.example'
        ? new RegExp(`^#?\\s*${name}=`, 'm')
        : new RegExp('^\\|[^\\n]*`' + name + '`[^\\n]*\\|\\s*$', 'm');
      return !entry.test(source);
    });
    assert.equal(missing.length, 0, `Missing from ${file}: ${missing.join(', ')}`);
  });
}
