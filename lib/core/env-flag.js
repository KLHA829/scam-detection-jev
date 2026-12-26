// @ts-check
'use strict';

const OFF_VALUES = new Set(['0', 'false', 'off', 'no', 'disabled']);

/**
 * On/off environment setting. Blank means unset; any other unlisted value means on.
 * @param {NodeJS.ProcessEnv | null | undefined} env
 * @param {string} name
 * @param {boolean} [defaultValue]
 */
function envFlag(env, name, defaultValue = false) {
  const value = String(env?.[name] ?? '').trim().toLowerCase();
  return value === '' ? defaultValue : !OFF_VALUES.has(value);
}

module.exports = { envFlag };
