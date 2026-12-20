#!/usr/bin/env node
'use strict';

/**
 * Isolated-message policy regression with a fixed benign model stub.
 *
 *   node scripts/legit-fpr.js                    # report
 *   node scripts/legit-fpr.js --update-baseline  # rewrite fixtures/legit-fpr-baseline.json
 */

const fs = require('fs');

const {
  BASELINE_PATH,
  runLegitBenchmark,
  falsePositives,
  summarize,
} = require('../test/support/legit-fpr');

async function main() {
  const results = await runLegitBenchmark();
  const found = falsePositives(results);
  const bodies = new Map(results.map((r) => [r.message.id, r.message]));

  console.log('Offline policy regression on isolated legitimate messages. The benign stub always returns no_action.');
  console.log('Real-model false-positive rate and scam recall remain unmeasured.\n');
  console.log('| contact | cases | auto-blocks | auto-archives (including blocks) | deferred | stub reviews |');
  console.log('|---|---|---|---|---|---|');
  for (const row of summarize(results)) {
    console.log(`| ${row.contact} | ${row.messages} | ${row.blocked} | ${row.archived} | ${row.deferred} | ${row.reachedLlm} |`);
  }
  console.log(`\nAutomatic actions under the benign stub (${found.length})`);
  for (const fp of found) {
    const m = bodies.get(fp.id);
    const fwd = m.forwarded ? ' forwarded' : '';
    console.log(`- ${fp.id} ${fp.contact}${fwd} -> ${fp.action} (${fp.rule}): ${m.body.replace(/\s+/g, ' ')}`);
  }
  const signals = new Map();
  for (const { rule } of results) {
    if (rule) signals.set(rule, (signals.get(rule) || 0) + 1);
  }
  for (const [rule, count] of signals) console.log(`${count} cases triggered the ${rule} review signal`);

  if (process.argv.includes('--update-baseline')) {
    const lines = found.map((fp) => `  ${JSON.stringify(fp)}`).join(',\n');
    fs.writeFileSync(BASELINE_PATH, `{\n "falsePositives": [\n${lines}\n ]\n}\n`);
    console.log(`\nwrote ${BASELINE_PATH}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
