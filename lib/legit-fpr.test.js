'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  loadLegitMessages,
  loadBaseline,
  runLegitBenchmark,
  falsePositives,
} = require('../test/support/legit-fpr');

describe('isolated legitimate-message policy regression with a benign stub', () => {
  it('has a few hundred unique legit messages across categories and languages', () => {
    const messages = loadLegitMessages();
    assert.ok(messages.length >= 300, `${messages.length} messages`);
    assert.equal(new Set(messages.map((m) => m.id)).size, messages.length);
    for (const lang of ['yue', 'zh-Hant', 'zh-Hans', 'en', 'mixed']) {
      assert.ok(messages.some((m) => m.lang === lang), lang);
    }
    for (const category of ['family', 'bank', 'delivery', 'clinic', 'gov', 'warning']) {
      assert.ok(messages.some((m) => m.category === category), category);
    }
  });

  it('checks every saved and unsaved case against the automatic-action baseline', async () => {
    const results = await runLegitBenchmark();
    assert.equal(results.length, 644);
    assert.equal(results.filter((r) => r.savedContact).length, results.length / 2);
    assert.ok(results.every((r) => r.reachedLlm && !r.deferred));
    assert.deepEqual(
      falsePositives(results),
      loadBaseline(),
      'Benign stub policy results changed. Run `node scripts/legit-fpr.js` to see them. ' +
        'If the change is intended, rerun it with --update-baseline and commit the baseline.',
    );
  });

  it('rejects skipped reviews instead of treating them as benign verdicts', async () => {
    await assert.rejects(runLegitBenchmark([{ id: 'empty', body: ' ' }]), /empty_body/);
  });
});
