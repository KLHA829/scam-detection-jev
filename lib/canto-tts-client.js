'use strict';

const { createAbortDeadline } = require('./abort-deadline');

/** @param {NodeJS.ProcessEnv} [env] */
function createCantoTtsClient(env = process.env) {
  if (env.OPERATOR_TTS_ENABLED !== '1') return null;
  const port = env.OPERATOR_TTS_PORT ?? '8768';
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
    throw new Error('invalid OPERATOR_TTS_PORT');
  }
  const url = `http://127.0.0.1:${Number(port)}/v1/synthesize`;
  const timeoutMs = Number(env.OPERATOR_TTS_TIMEOUT_MS || 15000);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647) {
    throw new Error('invalid OPERATOR_TTS_TIMEOUT_MS');
  }

  return {
    timeoutMs,
    /** @param {string} text @param {AbortSignal} [signal] */
    async synthesize(text, signal) {
      const { controller, dispose } = createAbortDeadline(timeoutMs, signal);
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text }),
          redirect: 'error',
          signal: controller.signal,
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
      } finally {
        dispose();
      }
    },
  };
}

module.exports = { createCantoTtsClient };
