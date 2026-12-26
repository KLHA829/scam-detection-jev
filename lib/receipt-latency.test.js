'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { measureReceiptLatency } = require('../test/support/receipt-latency');
const { SAFETY_ADVICE } = require('./core/review-prompt');

describe('automatic receipt queue isolation', () => {
  for (const options of [
    { maskFails: false },
    { maskFails: true },
    { maskFails: true, archiveFails: true },
  ]) {
    it(`does not hold up another chat archive: ${JSON.stringify(options)}`, async () => {
      const result = await measureReceiptLatency(250, options);
      assert.equal(result.bArchivedWhileMaskPending, true);
      assert.ok(result.archiveLatency < 150, `B archive took ${result.archiveLatency} ms`);
      assert.equal(result.notices.length, 2);
      for (const name of ['A', 'B']) {
        assert.ok(result.events.indexOf(`${name}:archive`) < result.events.indexOf(`${name}:receipt`));
      }
      const a = result.notices.find((text) => text.includes('邊個：Local A'));
      assert.match(a, options.archiveFails ? /^🤖 收埋未完成/ : /^🤖 已收埋對話，未封鎖/);
      assert.ok(a.includes(SAFETY_ADVICE));
      assert.ok(result.events.indexOf('A:receipt') < result.events.indexOf('A:mask-started'));
      // The first mask finishes after B's receipt. Skip A's stale model request.
      assert.equal(result.guides.length, options.maskFails ? 0 : 1);
      for (const guide of result.guides) assert.match(guide, /2222.*可能.*假網站/);
      assert.equal(result.prompts.length, options.maskFails ? 0 : 1);
      for (const prompt of result.prompts) {
        assert.doesNotMatch(JSON.stringify(prompt), /Local [AB]|85290001111|85290002222/);
      }
    });
  }
});
