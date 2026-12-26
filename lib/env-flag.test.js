'use strict';

const { it } = require('node:test');
const assert = require('node:assert/strict');

const { blockEnabled, pitchLabelEnabled } = require('./core/block-policy');
const { contextLlmEnabled } = require('./pipeline/context-llm');
const { heuristicEnabled } = require('./pipeline/link-rules');
const { llmReviewEnabled } = require('./pipeline/llm-review');

const SWITCHES = [
  ['BLOCK_ENABLED', blockEnabled, true],
  ['PITCH_LABEL_ENABLED', pitchLabelEnabled, false],
  ['CONTEXT_LLM_ENABLED', contextLlmEnabled, true],
  ['HEURISTIC_ENABLED', heuristicEnabled, true],
  ['LLM_REVIEW_ENABLED', llmReviewEnabled, true],
];

for (const [name, enabled, defaultValue] of SWITCHES) {
  it(`${name} understands every spelling of off`, () => {
    for (const value of ['0', 'false', 'FALSE', ' false ', '0 ', 'off', 'Off', 'no', 'disabled']) {
      assert.equal(enabled({ [name]: value }), false, JSON.stringify(value));
    }
    for (const value of ['1', 'true', ' on ', 'yes']) assert.equal(enabled({ [name]: value }), true, value);
    for (const value of [undefined, '', '  ']) assert.equal(enabled({ [name]: value }), defaultValue);
  });
}
