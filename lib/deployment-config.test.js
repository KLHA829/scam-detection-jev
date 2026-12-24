'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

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
  });

  it('aligns bot Dockerfile base versions with go.mod and CI and adds a liveness healthcheck', () => {
    const dockerfile = readRepo('Dockerfile');
    const goMod = readRepo('wa-bridge/go.mod');
    const goVersion = (goMod.match(/^go (\d+\.\d+)/m) || [])[1];
    assert.equal(goVersion, '1.26');
    assert.match(dockerfile, /^FROM golang:1\.26-bookworm AS wa-bridge-builder/m);
    assert.match(dockerfile, /^FROM node:(?:20|22)-bookworm-slim/m);
    assert.match(dockerfile, /^HEALTHCHECK /m);
    assert.match(dockerfile, /whatsapp-bot\.js/);
    assert.match(dockerfile, /\/app\/wa-bridge\/wa-bridge/);
    assert.match(dockerfile, /WA_BRIDGE_BIN/);
    assert.match(dockerfile, /WA_BRIDGE_TOKEN/);
    assert.match(dockerfile, /WA_BRIDGE_URL/);
    assert.match(dockerfile, /toLowerCase\(\)/);
    assert.match(dockerfile, /raw==='0'\|\|raw==='false'\?false/);
  });

  it('composes both services with health gating, shared env, memory caps, and named volumes', () => {
    const compose = readRepo('docker-compose.yml');
    assert.match(compose, /^\s{2}mask-worker:/m);
    assert.match(compose, /^\s{2}whatsapp-bot:/m);
    assert.match(compose, /dockerfile: Dockerfile\.mask/);
    assert.match(compose, /JEVLIKE_BACKEND:\s*\$\{JEVLIKE_BACKEND:-onnx\}/);
    assert.match(compose, /condition: service_healthy/);
    assert.match(compose, /env_file: \.env/);
    assert.match(compose, /restart: unless-stopped/);
    assert.match(compose, /mem_limit:/);
    assert.match(compose, /bot-data:\/data/);
    assert.match(compose, /mask-models:\/models/);
    assert.match(compose, /mask-cache:\/cache/);
    assert.match(compose, /depends_on:\s*\n\s+mask-worker:/);
  });
});
