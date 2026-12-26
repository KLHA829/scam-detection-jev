'use strict';

const log = require('../core/log');
const { removeQrFile } = require('../clients/qr-pairing');

/**
 * @typedef {Object} GracefulShutdownOptions
 * @property {{ destroy?: () => any } | null} [transport]
 * @property {{ stop?: () => void } | null} [cleanup]
 * @property {(() => void) | null} [stopWatcher]
 * @property {NodeJS.ProcessEnv} [env]
 * @property {number} [timeoutMs]
 * @property {(code: number) => void} [onExit]
 * @property {any} [stateDb]
 */

/**
 * Build an idempotent shutdown runner. Every step is individually guarded so a
 * failure in one cleanup step never skips the next.
 * @param {GracefulShutdownOptions} [options]
 * @returns {(signal?: string) => Promise<number>}
 */
function createGracefulShutdown({
  transport = null,
  cleanup = null,
  stopWatcher = null,
  env = process.env,
  timeoutMs = 5000,
  onExit,
  stateDb = null,
} = {}) {
  /** @type {Promise<number> | null} */
  let inFlight = null;
  const timeout = Number.isFinite(timeoutMs) && timeoutMs >= 0 ? timeoutMs : 5000;

  return function shutdown(signal) {
    if (inFlight) return inFlight;
    inFlight = (async () => {
      log.info('shutting down WhatsApp bot', { signal });
      try {
        cleanup?.stop?.();
      } catch (err) {
        log.warn('shutdown cleanup failed', { error: err && err.message ? err.message : String(err) });
      }
      try {
        stopWatcher?.();
      } catch (err) {
        log.warn('shutdown watcher cleanup failed', { error: err && err.message ? err.message : String(err) });
      }
      const qrOutPath = String(((env || process.env).WA_QR_OUT_PATH) || '').trim();
      if (qrOutPath) {
        try {
          removeQrFile(qrOutPath);
        } catch (err) {
          log.warn('QR pairing page cleanup failed', { path: qrOutPath, error: err && err.message ? err.message : String(err) });
        }
      }

      let code = 0;
      const destroy = transport && typeof transport.destroy === 'function'
        ? transport.destroy.bind(transport)
        : null;
      if (destroy) {
        /** @type {ReturnType<typeof setTimeout> | null} */
        let timer = null;
        try {
          await Promise.race([
            Promise.resolve().then(() => destroy()),
            new Promise((_resolve, reject) => {
              timer = setTimeout(() => reject(new Error('transport destroy timed out')), timeout);
              if (timer && typeof timer.unref === 'function') timer.unref();
            }),
          ]);
        } catch (err) {
          code = 1;
          log.warn('transport destroy failed or timed out during shutdown', {
            error: err && err.message ? err.message : String(err),
          });
        } finally {
          if (timer) clearTimeout(timer);
        }
      }
      try {
        stateDb?.close?.();
      } catch (err) {
        log.warn('state database close failed', { error: err && err.message ? err.message : String(err) });
      }
      try {
        onExit?.(code);
      } catch (err) {
        log.warn('shutdown exit handler failed', { error: err && err.message ? err.message : String(err) });
      }
      return code;
    })();
    return inFlight;
  };
}

module.exports = {
  createGracefulShutdown,
};
