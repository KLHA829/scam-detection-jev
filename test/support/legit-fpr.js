'use strict';

const fs = require('fs');
const path = require('path');

const log = require('../../lib/log');
const { processIncomingMessage } = require('../../lib/handle-incoming');
const { createRecentContext } = require('../../lib/context-llm');
const { notScamLlmFetch, primaryPathDeps } = require('../../lib/test-llm');

const ROOT = path.join(__dirname, '..', '..');
const CORPUS_PATH = path.join(ROOT, 'fixtures', 'legit-messages.json');
const BASELINE_PATH = path.join(ROOT, 'fixtures', 'legit-fpr-baseline.json');
const MALICIOUS_HOSTS_PATH = path.join(ROOT, 'data', 'malicious-hosts.json');

function loadLegitMessages(file = CORPUS_PATH) {
  return JSON.parse(fs.readFileSync(file, 'utf8')).messages;
}

function loadBaseline(file = BASELINE_PATH) {
  return JSON.parse(fs.readFileSync(file, 'utf8')).falsePositives;
}

function createLegitDeps() {
  return primaryPathDeps({
    env: { CONTEXT_LLM_ENABLED: '1', LLM_REVIEW_COOLDOWN_MS: '0', LLM_REVIEW_MIN_CONFIDENCE: '0.7' },
    operatorMode: 'auto',
    recentContext: createRecentContext(),
    fetchImpl: notScamLlmFetch({ action: 'no_action' }),
    blockContact: async () => ({ renamed: true, blocked: true, muted: true, errors: [] }),
    recordBlock: async () => {},
  });
}

// Keep the baseline single-turn. The conversation tests replay history separately.
async function runLegitMessage(message, { savedContact }) {
  const deps = createLegitDeps();
  let calls = 0;
  const benign = deps.llmReview.fetchImpl;
  deps.llmReview.fetchImpl = async () => {
    calls += 1;
    return benign();
  };
  const out = await processIncomingMessage(
    {
      type: 'chat',
      body: message.body,
      chatId: `${message.id}-${savedContact ? 'saved' : 'unsaved'}@c.us`,
      savedContact,
      isForwarded: message.forwarded === true,
    },
    deps,
  );
  if (calls !== 1 || !out.llmReview?.ok || out.llmReview.action !== 'no_action') {
    const reason = out.llmTrigger?.skipped || out.llmReview?.reason || 'missing verdict';
    throw new Error(`${message.id}: expected one benign stub review, got ${calls} calls (${reason})`);
  }
  return {
    action: out.blocked ? 'block' : out.archived ? 'archive' : 'ignore',
    deferred: out.deferred,
    reason: out.decision.blockReason || out.decision.archiveReason || null,
    rule: out.heuristic && out.heuristic.hit ? out.heuristic.id : null,
    reachedLlm: calls > 0,
  };
}

/** Each message runs once from an unsaved and once from a saved contact. */
async function runLegitBenchmark(messages = loadLegitMessages()) {
  const quiet = ['scan', 'info', 'ok', 'warn'];
  const saved = quiet.map((level) => log[level]);
  const hostsPath = process.env.MALICIOUS_HOSTS_PATH;
  for (const level of quiet) log[level] = () => {};
  // Measure the shipped host list, not a local override.
  process.env.MALICIOUS_HOSTS_PATH = MALICIOUS_HOSTS_PATH;
  try {
    const results = [];
    for (const message of messages) {
      for (const savedContact of [false, true]) {
        results.push({ message, savedContact, ...(await runLegitMessage(message, { savedContact })) });
      }
    }
    return results;
  } finally {
    quiet.forEach((level, i) => { log[level] = saved[i]; });
    if (hostsPath === undefined) delete process.env.MALICIOUS_HOSTS_PATH;
    else process.env.MALICIOUS_HOSTS_PATH = hostsPath;
  }
}

/** Stable, sorted list used by the baseline file and the test. */
function falsePositives(results) {
  return results
    .filter((r) => r.action !== 'ignore')
    .map((r) => ({
      id: r.message.id,
      contact: r.savedContact ? 'saved' : 'unsaved',
      action: r.action,
      rule: r.rule,
    }))
    .sort((a, b) => `${a.id}|${a.contact}`.localeCompare(`${b.id}|${b.contact}`));
}

function summarize(results) {
  const rows = [];
  for (const contact of ['unsaved', 'saved']) {
    const runs = results.filter((r) => (r.savedContact ? 'saved' : 'unsaved') === contact);
    rows.push({
      contact,
      messages: runs.length,
      blocked: runs.filter((r) => r.action === 'block').length,
      archived: runs.filter((r) => r.action !== 'ignore').length,
      deferred: runs.filter((r) => r.deferred).length,
      reachedLlm: runs.filter((r) => r.reachedLlm).length,
    });
  }
  return rows;
}

module.exports = {
  BASELINE_PATH,
  loadLegitMessages,
  loadBaseline,
  createLegitDeps,
  runLegitMessage,
  runLegitBenchmark,
  falsePositives,
  summarize,
};
