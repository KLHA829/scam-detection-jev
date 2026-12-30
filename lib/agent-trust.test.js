'use strict';

/**
 * CI locks for agent-trust waves 1–2: stale docs, copy-traps, import boundaries.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const ROOT = path.join(__dirname, '..');

function readRepo(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

describe('agent-trust — PII mask downloader pins the documented v12.2 bundle assets and hashes', () => {
  it('PII mask downloader pins the documented v12.2 bundle assets and hashes', () => {
    const downloader = readRepo('scripts/download_pii_mask_ckpt.sh');
    const modelsReadme = readRepo('models/README.md');
    for (const text of [downloader, modelsReadme]) {
      assert.match(text, /jevlike-pii-mask-v12\.2/);
      assert.match(text, /jevlike_hf_pii_mask_v5_conv_crf\.pt/);
      assert.match(text, /82a2f4154ee9576d846914358cb9e380c256e65ab3254dea7369bc5ace735fba/);
      assert.match(text, /jevlike_pii_name_guard_v122\.onnx/);
      assert.match(text, /063865f3a4dc01ff8d4778f08e167da0dab3f98e9958ee93bc1fc01aa84c801d/);
    }
  });
});

describe('agent-trust — corpus stays offline', () => {
  const roots = ['whatsapp-bot.js', 'lib'];

  for (const rel of roots) {
    it(`${rel} must not import data/corpus`, () => {
      if (rel.endsWith('.js')) {
        assert.doesNotMatch(readRepo(rel), /data\/corpus/);
        return;
      }
      const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const file = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            walk(file);
            continue;
          }
          if (!entry.name.endsWith('.js') || entry.name === 'agent-trust.test.js') continue;
          assert.doesNotMatch(
            fs.readFileSync(file, 'utf8'),
            /data\/corpus/,
            `${path.relative(ROOT, file)} imports data/corpus`,
          );
        }
      };
      walk(path.join(ROOT, rel));
    });
  }
});

describe('agent-trust — live path masks before LLM review', () => {
  const src = readRepo('lib/pipeline/handle-incoming.js');

  it('handle-incoming primary LLM path masks before reviewRedactedMessage', () => {
    const fnStart = src.indexOf('async function runIncomingMessage');
    assert.notEqual(fnStart, -1);
    const body = src.slice(fnStart);
    const maskIdx = body.indexOf('maskClient.maskMessages');
    const reviewIdx = body.indexOf('reviewRedactedMessage(redacted');
    assert.notEqual(maskIdx, -1);
    assert.notEqual(reviewIdx, -1);
    assert.ok(maskIdx < reviewIdx, 'mask must run before reviewRedactedMessage in runIncomingMessage');
  });

  it('context-llm reviewOpeningMessages masks before chat API', () => {
    const ctx = readRepo('lib/pipeline/context-llm.js');
    const fnStart = ctx.indexOf('async function reviewOpeningMessages');
    const body = ctx.slice(fnStart);
    const maskIdx = body.indexOf('maskClient.maskMessages');
    const reviewIdx = body.indexOf('reviewMaskedTranscript');
    assert.ok(maskIdx !== -1 && reviewIdx !== -1 && maskIdx < reviewIdx);
  });
});

describe('agent-trust — secrets and config surface (read-only)', () => {
  it('.env is listed in .gitignore', () => {
    const gi = readRepo('.gitignore');
    assert.match(gi, /^\.env$/m);
  });

  it('git must not track a root .env file', () => {
    const tracked = execSync('git ls-files -- .env', {
      encoding: 'utf8',
      cwd: ROOT,
    }).trim();
    assert.equal(tracked, '');
  });

  it('.env.example must not ship placeholder API secrets', () => {
    const example = readRepo('.env.example');
    assert.doesNotMatch(example, /sk-[a-zA-Z0-9]{20,}/);
    assert.doesNotMatch(example, /OPENAI_API_KEY=\S+/);
  });
});

describe('agent-trust — production must not require offline mask stub', () => {
  const liveModules = [
    'lib/pipeline/handle-incoming.js',
    'lib/pipeline/llm-review.js',
    'lib/pipeline/context-llm.js',
    'lib/clients/chat-client.js',
    'whatsapp-bot.js',
  ];

  for (const rel of liveModules) {
    it(`${rel} must not require mask-spans stub`, () => {
      const src = readRepo(rel);
      assert.doesNotMatch(src, /mask-spans/);
      assert.doesNotMatch(src, /mask-spans-stub/);
    });
  }
});
