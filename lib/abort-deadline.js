'use strict';

/** @param {number} timeoutMs @param {AbortSignal} [parent] */
function createAbortDeadline(timeoutMs, parent) {
  const controller = new AbortController();
  const abort = () => controller.abort(parent?.reason);
  if (parent?.aborted) abort();
  else parent?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => controller.abort(new DOMException('The operation timed out', 'TimeoutError')), timeoutMs);
  timer.unref();
  return {
    controller,
    dispose() {
      clearTimeout(timer);
      parent?.removeEventListener('abort', abort);
    },
  };
}

module.exports = { createAbortDeadline };
