'use strict';

const assert = require('node:assert/strict');
const { readFileSync, readdirSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const profile = require('../data/canto-tts-model.json');
const manifest = require('../data/operator-tts/manifest.json');
const { clipDirectory, normalizeSpeechText, readCachedClip, sha256, speechKey } = require('./canto-tts-cache');
const { fixedOperatorPhrases } = require('./operator-tts-phrases');

test('bundled operator audio matches current copy, model revision, voice and clip digests', () => {
  assert.equal(manifest.revision, profile.revision);
  assert.deepEqual(manifest.voice, profile.voice);
  const phrases = [...new Set(fixedOperatorPhrases().map(normalizeSpeechText))];
  assert.deepEqual(manifest.clips.map(({ text, key }) => ({ text, key })),
    phrases.map((text) => ({ text, key: speechKey(text) })));
  assert.deepEqual(readdirSync(clipDirectory).filter((name) => name.endsWith('.ogg')).sort(),
    manifest.clips.map(({ key }) => `${key}.ogg`).sort());
  for (const { key, sha256: digest } of manifest.clips) {
    const audio = readFileSync(join(clipDirectory, `${key}.ogg`));
    assert.equal(audio.toString('ascii', 0, 4), 'OggS');
    assert.ok(audio.includes('OpusHead'));
    assert.equal(sha256(audio), digest);
  }
});

test('only normalized exact phrases resolve without the TTS worker', async () => {
  const clip = await readCachedClip(' 18222\n');
  assert.ok(clip);
  clip.fill(0);
  assert.equal((await readCachedClip('18222')).toString('ascii', 0, 4), 'OggS');
  assert.equal(await readCachedClip('18223'), null);
  assert.equal(await readCachedClip('請打 18222'), null);
  assert.equal(speechKey(' café '), speechKey('cafe\u0301'));
});
