'use strict';

const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { readFile } = require('node:fs/promises');
const { join } = require('node:path');

const { revision, voice } = JSON.parse(readFileSync(join(__dirname, '..', 'data', 'canto-tts-model.json'), 'utf8'));
const clipDirectory = join(__dirname, '..', 'data', 'operator-tts');
/** @type {Map<string, {text: string, key: string, sha256: string}>|undefined} */
let index;
/** @type {Map<string, Buffer>} */
const verifiedAudio = new Map();

/** @param {string|Buffer} data */
function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

/** @param {string} text */
function normalizeSpeechText(text) {
  return text.trim().normalize('NFC');
}

/** @param {string} text */
function speechKey(text) {
  return sha256(JSON.stringify([normalizeSpeechText(text), revision, voice]));
}

/** @param {string} text */
async function readCachedClip(text) {
  try {
    if (!index) {
      const manifest = JSON.parse(readFileSync(join(clipDirectory, 'manifest.json'), 'utf8'));
      if (manifest.revision !== revision || JSON.stringify(manifest.voice) !== JSON.stringify(voice)) return null;
      index = new Map(manifest.clips.map((clip) => [clip.text, clip]));
    }
    const normalized = normalizeSpeechText(text);
    const clip = index.get(normalized);
    if (!clip) return null;
    const verified = verifiedAudio.get(normalized);
    if (verified) return Buffer.from(verified);
    const key = speechKey(normalized);
    if (clip.key !== key) return null;
    const audio = await readFile(join(clipDirectory, `${key}.ogg`));
    if (sha256(audio) !== clip.sha256) return null;
    verifiedAudio.set(normalized, audio);
    return Buffer.from(audio);
  } catch {
    return null;
  }
}

module.exports = { clipDirectory, normalizeSpeechText, readCachedClip, revision, sha256, speechKey, voice };
