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

describe('agent-trust — PII mask downloader pins the documented v5 conv-crf asset and hash', () => {
  it('PII mask downloader pins the documented v5 conv-crf asset and hash', () => {
    const downloader = readRepo('scripts/download_pii_mask_ckpt.sh');
    const modelsReadme = readRepo('models/README.md');
    for (const text of [downloader, modelsReadme]) {
      assert.match(text, /jevlike-pii-mask-v5-conv-crf/);
      assert.match(text, /jevlike_hf_pii_mask_v5_conv_crf\.pt/);
      assert.match(text, /82a2f4154ee9576d846914358cb9e380c256e65ab3254dea7369bc5ace735fba/);
    }
  });
});

describe('agent-trust — live inbound copy-traps', () => {
  const inboundFiles = ['lib/handle-incoming.js', 'whatsapp-bot.js'];

  for (const rel of inboundFiles) {
    it(`${rel} must not reference scoreClient`, () => {
      const src = readRepo(rel);
      assert.equal(/\bscoreClient\b/.test(src), false, `${rel} still contains scoreClient`);
    });

    it(`${rel} must not load the lab scoring rubric`, () => {
      const src = readRepo(rel);
      assert.doesNotMatch(src, /score-message'\)/);
      assert.doesNotMatch(src, /\b(loadRubric|RUBRIC_PATH)\b/);
    });
  }

  it('handle-incoming must not import lab scoreMessage', () => {
    const src = readRepo('lib/handle-incoming.js');
    assert.equal(/\bscoreMessage\b/.test(src), false);
    assert.doesNotMatch(src, /lab\/score-message/);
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
      const dir = path.join(ROOT, rel);
      for (const name of fs.readdirSync(dir)) {
        if (!name.endsWith('.js') || name === 'agent-trust.test.js') continue;
        const file = path.join(dir, name);
        if (!fs.statSync(file).isFile()) continue;
        assert.doesNotMatch(
          fs.readFileSync(file, 'utf8'),
          /data\/corpus/,
          `${rel}/${name} imports data/corpus`,
        );
      }
    });
  }
});

describe('agent-trust — live path masks before LLM review', () => {
  const src = readRepo('lib/handle-incoming.js');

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
    const ctx = readRepo('lib/context-llm.js');
    const fnStart = ctx.indexOf('async function reviewOpeningMessages');
    const body = ctx.slice(fnStart);
    const maskIdx = body.indexOf('maskClient.maskMessages');
    const reviewIdx = body.indexOf('reviewMaskedTranscript');
    assert.ok(maskIdx !== -1 && reviewIdx !== -1 && maskIdx < reviewIdx);
  });

  it('handle-incoming must not import lab scoreMessage', () => {
    assert.doesNotMatch(src, /lab\/score-message/);
    assert.doesNotMatch(src, /\bscoreMessage\s*\(/);
  });

  it('whatsapp-bot.js must not import lab scoreMessage', () => {
    const bot = readRepo('whatsapp-bot.js');
    assert.doesNotMatch(bot, /lab\/score-message/);
    assert.doesNotMatch(bot, /\bscoreMessage\b/);
  });
});

describe('agent-trust — secrets and config surface (read-only)', () => {
  it('.env and legacy WhatsApp profile artifacts are listed in ignore files', () => {
    const gi = readRepo('.gitignore');
    const dockerignore = readRepo('.dockerignore');
    assert.match(gi, /^\.env$/m);
    for (const rel of ['.wwebjs_auth', '.wwebjs_cache']) {
      assert.match(gi, new RegExp(`^${rel.replace('.', '\\.')}/$`, 'm'));
      assert.match(dockerignore, new RegExp(`^${rel.replace('.', '\\.')}$`, 'm'));
    }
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
    'lib/handle-incoming.js',
    'lib/llm-review.js',
    'lib/context-llm.js',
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

describe('agent-trust — legacy scorer scaffolding and /v1/score stay deleted', () => {
  const deletedFiles = [
    'lib/decide-incoming.js',
    'lib/thread-context.js',
    'lab/score-message.js',
    'lib/score-message.js',
    'scoring-rubric.json',
    'scripts/download_jevlike_ckpt.sh',
    'lib/scorer.test.js',
  ];

  for (const rel of deletedFiles) {
    it(`${rel} remains deleted`, () => {
      assert.equal(fs.existsSync(path.join(ROOT, rel)), false);
    });
  }

  for (const rel of ['lib/handle-incoming.js', 'whatsapp-bot.js']) {
    it(`${rel} does not reference removed decideIncomingAction/primaryScoreResult/threadContext`, () => {
      const src = readRepo(rel);
      assert.doesNotMatch(src, /\b(decideIncomingAction|primaryScoreResult|threadContext)\b/);
    });
  }

  const rootPyFiles = fs
    .readdirSync(ROOT)
    .filter((name) => name.endsWith('.py') && !name.startsWith('test_'))
    .sort();
  for (const rel of [...rootPyFiles, 'lib/jevlike-client.js', 'stub-jevlike.js']) {
    it(`${rel} stays mask-only without /v1/score scorer symbols`, () => {
      const src = readRepo(rel);
      assert.doesNotMatch(src, /\/v1\/score/);
      assert.doesNotMatch(src, /\b(score_text|scoreText|resolveScoreUrl|payloadFromProb)\b/);
      assert.doesNotMatch(src, /\bJEVLIKE_CKPT\b/);
    });
  }
});

describe('agent-trust — wwebjs transport and Puppeteer stay deleted', () => {
  it('lib/wa-transport/wwebjs.js remains deleted and package.json omits whatsapp-web.js/puppeteer', () => {
    assert.equal(fs.existsSync(path.join(ROOT, 'lib/wa-transport/wwebjs.js')), false);
    const pkg = JSON.parse(readRepo('package.json'));
    const allDeps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
    assert.equal(Object.hasOwn(allDeps, 'whatsapp-web.js'), false);
    assert.equal(Object.hasOwn(allDeps, 'puppeteer'), false);
  });

  for (const rel of [
    'whatsapp-bot.js',
    'lib/wa-transport/whatsmeow.js',
    'lib/wa-actions.js',
    'lib/lid.js',
    'lib/sender-contact.js',
  ]) {
    it(`${rel} contains no wwebjs, Puppeteer, or legacy client fallbacks`, () => {
      const src = readRepo(rel);
      assert.doesNotMatch(src, /whatsapp-web\.js/);
      assert.doesNotMatch(src, /\bpuppeteer/i);
      assert.doesNotMatch(src, /\bwwebjs\b/i);
      assert.doesNotMatch(
        src,
        /\b(saveOrEditAddressbookContact|deleteAddressbookContact|getContactLidAndPhone|getContactById)\b/,
      );
    });
  }
});
