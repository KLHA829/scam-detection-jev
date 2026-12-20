'use strict';

const { readCachedClip, voice } = require('./canto-tts-cache');

/** @param {NodeJS.ProcessEnv} [env] */
function createCantoTtsClient(env = process.env) {
  if (env.OPERATOR_TTS_ENABLED !== '1') return null;
  const port = env.OPERATOR_TTS_PORT ?? '8767';
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
    throw new Error('invalid OPERATOR_TTS_PORT');
  }
  const url = `http://127.0.0.1:${Number(port)}/v1/synthesize`;
  const timeoutMs = Number(env.OPERATOR_TTS_TIMEOUT_MS || 15000);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647) {
    throw new Error('invalid OPERATOR_TTS_TIMEOUT_MS');
  }

  const stockModel = (env.OPERATOR_TTS_MODEL_DIR ?? 'models/canto-tts-nano') === 'models/canto-tts-nano';
  const stockBudget = (env.OPERATOR_TTS_MAX_FRAMES ?? String(voice.maxFrames)) === String(voice.maxFrames);

  /** @param {string} text */
  async function synthesize(text) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text }),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok || res.headers.get('content-type') !== 'audio/wav') {
      await res.body?.cancel();
      throw new Error(`Cantonese TTS HTTP ${res.status}: expected WAV audio`);
    }
    const audio = Buffer.from(await res.arrayBuffer());
    if (audio.length <= 44 || audio.toString('ascii', 0, 4) !== 'RIFF' ||
        audio.toString('ascii', 8, 12) !== 'WAVE') {
      throw new Error('Cantonese TTS returned invalid WAV audio');
    }
    return audio;
  }

  return {
    synthesize,
    /** @param {string} text */
    async synthesizeClip(text) {
      const audio = stockModel && stockBudget ? await readCachedClip(text) : null;
      if (audio) return { audio, contentType: 'audio/ogg' };
      return { audio: await synthesize(text), contentType: 'audio/wav' };
    },
  };
}

module.exports = { createCantoTtsClient };
