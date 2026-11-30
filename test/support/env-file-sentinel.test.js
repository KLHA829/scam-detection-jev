'use strict';

const { it } = require('node:test');
const assert = require('node:assert/strict');

it('env-file sentinel stays unset under run-tests.js isolation', () => {
  assert.equal(process.env.RUN_TESTS_ENV_FILE_SENTINEL, undefined);
});
