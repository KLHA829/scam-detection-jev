'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

async function drive(repo = path.resolve(__dirname, '../..'), options = {}) {
  const { processIncomingMessage } = require(path.join(repo, 'lib/pipeline/handle-incoming'));
  const { deliverGuidedReview } = require(path.join(repo, 'lib/operator/deliver-review'));
  const { applyReviewChoice } = require(path.join(repo, 'lib/operator/apply-review-choice'));
  const { createReviewQueue } = require(path.join(repo, 'lib/store/review-queue'));
  const { readRecentBlockRecords } = require(path.join(repo, 'lib/store/block-log'));
  const { createStubJevlikeClient } = require(path.join(repo, 'stub-jevlike'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'placeholder-score-'));
  const env = {
    BOT_STATE_DB_PATH: path.join(dir, 'blocks.jsonl'),
    REVIEW_QUEUE_PATH: path.join(dir, 'queue.json'),
    LLM_REVIEW_ENABLED: 'true',
    LLM_REVIEW_COOLDOWN_MS: '0',
    LLM_REVIEW_MIN_CONFIDENCE: '0.7',
  };
  try {
    const deps = {
      env,
      maskClient: createStubJevlikeClient('benign'),
      llmReview: {
        enabled: true,
        apiUrl: 'http://llm.test/v1',
        fetchImpl: async () => new Response(JSON.stringify({
          choices: [{
            message: {
              content: JSON.stringify({ action: 'block', strong: true, confidence: 0.95, reason: 'listed_host' }),
            },
          }],
        }), { status: 200 }),
      },
      archiveChat: async () => { if (options.fail) throw new Error('archive down'); },
      blockContact: async () => { if (options.fail) throw new Error('block down'); return { blocked: true }; },
    };
    const input = { chatId: '85290000000@c.us', messageId: 'm1', type: 'chat',
      savedContact: false, body: 'https://malicious-block-test.invalid/' };
    await processIncomingMessage(input, deps);
    await processIncomingMessage({ ...input, savedContact: true }, deps);
    const result = await processIncomingMessage(input, { ...deps, operatorMode: 'guided' });
    const queue = createReviewQueue({ filePath: env.REVIEW_QUEUE_PATH });
    await deliverGuidedReview({ result, env, queue,
      sendPoll: async () => ({ id: { _serialized: 'poll1' } }),
    });
    const entry = createReviewQueue({ filePath: env.REVIEW_QUEUE_PATH }).get('poll1');
    const legacy = { ...entry, score: 0, pollId: 'legacy' };
    queue.add(legacy);
    const choices = [];
    for (const pollId of ['poll1', 'legacy']) {
      choices.push(await applyReviewChoice(queue.consume(pollId), 'block', {
        ...deps, getChat: async () => ({}),
      }));
      queue.settle(pollId);
    }
    const blockLines = fs.readFileSync(env.BOT_STATE_DB_PATH, 'utf8').trim().split('\n');
    const records = readRecentBlockRecords(20, env.BOT_STATE_DB_PATH);
    return { blockLines, records, entry, choices, legacy: createReviewQueue({ filePath: env.REVIEW_QUEUE_PATH }).get('legacy') };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (require.main === module) {
  drive(path.resolve(process.argv[2] || '.')).then(({ blockLines, entry }) => {
    console.log('BLOCK_LOG ' + blockLines.join('\nBLOCK_LOG '));
    console.log('REVIEW_QUEUE ' + JSON.stringify(entry));
  }).catch((err) => { console.error(err); process.exitCode = 1; });
}

module.exports = { drive };
