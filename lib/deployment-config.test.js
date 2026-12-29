'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const YAML = require('yaml');

const ROOT = path.join(__dirname, '..');
const readRepo = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

describe('Docker deployment configuration', () => {
  it('keeps the ONNX runtime requirements lightweight and pinned without PyTorch', () => {
    const requirements = readRepo('requirements-onnx-runtime.txt');
    const lines = requirements
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#'));
    assert.deepEqual(lines.map((line) => line.split('==')[0]).sort(), ['numpy', 'onnxruntime', 'tokenizers']);
    for (const line of lines) assert.match(line, /^[a-z0-9-]+==\d+\.\d+\.\d+$/);
    assert.doesNotMatch(requirements.toLowerCase(), /torch/);
    assert.match(readRepo('requirements-onnx.txt'), /^onnxruntime/m);
  });

  it('builds a non-root mask worker image with a healthcheck for ok + pii_mask', () => {
    const dockerfile = readRepo('Dockerfile.mask');
    assert.match(dockerfile, /^FROM python:3\.12-slim/m);
    assert.match(dockerfile, /requirements-onnx-runtime\.txt/);
    assert.match(dockerfile, /^USER (?!root\b)\w+/m);
    assert.match(dockerfile, /JEVLIKE_BACKEND=onnx/);
    assert.match(dockerfile, /^HEALTHCHECK /m);
    const healthcheck = dockerfile.split('HEALTHCHECK')[1] || '';
    assert.match(healthcheck, /\/health/);
    assert.match(healthcheck, /pii_mask/);
    assert.match(healthcheck, /data\.get\('ok'\)/);
    assert.match(dockerfile, /VOLUME \["\/models", "\/cache"\]/);

    const copyMatch = dockerfile.match(/^COPY\s+(.+\.py)\s+\.\//m);
    assert.ok(copyMatch, 'Dockerfile.mask must COPY root worker .py modules');
    const copiedPy = new Set(copyMatch[1].trim().split(/\s+/));
    const rootWorkerPy = fs
      .readdirSync(ROOT)
      .filter((name) => name.endsWith('.py') && !name.startsWith('test_'))
      .sort();
    for (const file of rootWorkerPy) {
      assert.ok(copiedPy.has(file), `Dockerfile.mask COPY line must include root worker module ${file}`);
    }
  });

  it('aligns bot Dockerfile base versions with go.mod and CI and adds a liveness healthcheck', () => {
    const dockerfile = readRepo('Dockerfile');
    const goMod = readRepo('wa-bridge/go.mod');
    const goVersion = (goMod.match(/^go (\d+\.\d+)/m) || [])[1];
    assert.equal(goVersion, '1.26');
    assert.match(dockerfile, /^FROM golang:1\.26-bookworm AS wa-bridge-builder/m);
    assert.match(dockerfile, /^FROM node:26-bookworm-slim/m);
    const ci = YAML.parse(readRepo('.github/workflows/test.yml'));
    assert.deepEqual(ci.jobs.test.strategy.matrix.node, [22, 26], 'CI must test the oldest supported Node and the Docker image version');
    assert.match(dockerfile, /^HEALTHCHECK /m);
    assert.match(dockerfile, /whatsapp-bot\.js/);
    assert.match(dockerfile, /\/app\/wa-bridge\/wa-bridge/);
    assert.match(dockerfile, /WA_BRIDGE_BIN/);
    assert.match(dockerfile, /WA_BRIDGE_TOKEN/);
    assert.match(dockerfile, /WA_BRIDGE_URL/);
    assert.match(dockerfile, /BOT_STATE_DB_PATH=\/data\/bot-state\.db/);
    assert.match(dockerfile, /WA_BRIDGE_DB_PATH=\/data\/wa-bridge\.db/);
    for (const legacy of ['WA_BRIDGE_CURSOR_PATH', 'OPERATOR_MODE_PATH', 'REVIEW_QUEUE_PATH', 'LLM_REVIEW_COOLDOWN_PATH', 'BOT_CONTACT_NAMES_PATH', 'USER_RESTORED_CHATS_PATH', 'RECENT_CONTEXT_PATH', 'BLOCK_LOG_PATH']) {
      assert.doesNotMatch(dockerfile, new RegExp(`${legacy}=`));
    }
    assert.match(dockerfile, /toLowerCase\(\)/);
    assert.match(dockerfile, /raw==='0'\|\|raw==='false'\?false/);
  });

  it('composes both services with health gating, shared env, memory caps, and named volumes', () => {
    const compose = YAML.parse(readRepo('docker-compose.yml'));
    const maskWorker = compose.services['mask-worker'];
    const bot = compose.services['whatsapp-bot'];
    assert.ok(maskWorker, 'mask-worker service must exist');
    assert.ok(bot, 'whatsapp-bot service must exist');
    assert.equal(maskWorker.build.dockerfile, 'Dockerfile.mask');
    assert.equal(maskWorker.env_file, undefined);
    assert.equal(bot.env_file, '.env');
    assert.equal(maskWorker.environment.JEVLIKE_BACKEND, 'onnx');
    for (const key of Object.keys(maskWorker.environment)) {
      assert.match(key, /^JEVLIKE_/);
    }
    for (const key of ['LLM_REVIEW_API_KEY', 'OPENAI_API_KEY', 'WA_BRIDGE_TOKEN']) {
      assert.equal(maskWorker.environment[key], undefined);
    }
    assert.equal(maskWorker.environment.JEVLIKE_HOST, '0.0.0.0');
    assert.equal(maskWorker.environment.JEVLIKE_PORT, '8766');
    assert.equal(maskWorker.environment.JEVLIKE_MASK_CKPT, '/models/jevlike_hf_pii_mask.pt');
    assert.equal(maskWorker.environment.JEVLIKE_ONNX_CACHE_DIR, '/cache');
    assert.equal(bot.depends_on['mask-worker'].condition, 'service_healthy');
    for (const service of [maskWorker, bot]) {
      assert.equal(service.restart, 'unless-stopped');
      assert.ok(service.mem_limit);
      assert.equal(service.init, true);
      assert.ok(service.security_opt.includes('no-new-privileges:true'));
      assert.equal(service.logging.driver, 'json-file');
      assert.equal(service.logging.options['max-size'], '10m');
      assert.equal(service.logging.options['max-file'], '3');
    }
    assert.ok(bot.volumes.includes('bot-data:/data'));
    assert.ok(maskWorker.volumes.includes('mask-models:/models'));
    assert.ok(maskWorker.volumes.includes('mask-cache:/cache'));
    for (const named of ['bot-data', 'mask-models', 'mask-cache']) {
      assert.ok(named in compose.volumes, `named volume ${named} must exist`);
    }
  });

  it('excludes secrets, tests, caches, and tooling from the Docker build context', () => {
    const lines = readRepo('.dockerignore')
      .split(/\r?\n/)
      .map((line) => line.trim());
    for (const entry of [
      '.env',
      '.env.*',
      '!.env.example',
      '*.log',
      '.github',
      'fixtures',
      'coverage',
      '**/__pycache__',
      '**/.ruff_cache',
      '**/*.test.js',
      '**/test_*.py',
      '**/*_test.go',
      'test/',
    ]) {
      assert.ok(lines.includes(entry), `.dockerignore must exclude ${entry}`);
    }
  });
});
