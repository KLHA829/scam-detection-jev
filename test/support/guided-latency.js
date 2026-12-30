'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { handleWaMessage } = require('../../whatsapp-bot');
const { stripBotPrefix } = require('../../lib/core/bot-message');
const { createActionPacer } = require('../../lib/core/action-pacer');
const { createReviewQueue } = require('../../lib/store/review-queue');

async function measureGuidedLatency({ stage = 'mask', fails = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guided-latency-'));
  const events = [];
  let pending = false;
  let started;
  const ready = new Promise((resolve) => { started = resolve; });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let archiveLatency;
  let archivedWhilePending;
  let bStarted;
  const start = performance.now();
  let slowed = false;
  async function slow() {
    if (slowed) return;
    slowed = true;
    pending = true;
    events.push('explanation');
    started();
    await gate;
    pending = false;
    if (fails) throw new Error('explanation unavailable');
  }
  let aMaskCalls = 0;
  const deps = {
    transport: {
      getSelfWid: () => 'self@c.us',
      async sendText(_wid, text) {
        const body = stripBotPrefix(text);
        if (body.startsWith('先停一停')) events.push('warning');
        else if (body.startsWith('AI 點睇')) events.push('guide');
        else {
          events.push('receipt');
          release();
        }
        return { id: `out-${events.length}` };
      },
      async sendPoll() {
        events.push('poll');
        return { id: `out-${events.length}` };
      },
      async archiveChat(chat) {
        events.push(`${chat.name}:archive`);
        archiveLatency = performance.now() - bStarted;
        archivedWhilePending = pending;
      },
    },
    pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
    env: { CONTEXT_LLM_ENABLED: '0', LLM_REVIEW_COOLDOWN_MS: '0', BLOCK_ENABLED: 'false' },
    operator: { mode: () => 'guided', awaitingChoice: () => false },
    reviewQueue: createReviewQueue({ filePath: path.join(dir, 'queue.json') }),
    maskClient: {
      async maskMessages(messages) {
        aMaskCalls += 1;
        if (stage === 'mask' && aMaskCalls >= 2) await slow();
        return { messages: messages.map(() => ({ spans: [] })) };
      },
    },
    llmReview: {
      enabled: true,
      apiUrl: 'http://llm.test/v1',
      async fetchImpl(_url, opts) {
        const sys = JSON.parse(opts.body).messages.find((m) => m.role === 'system').content;
        if (/"label"\s*:/.test(sys)) {
          return new Response(JSON.stringify({
            choices: [{
              message: {
                content: JSON.stringify({
                  label: 'scam',
                  confidence: 0.95,
                  signals: ['malicious_host'],
                  should_archive: true,
                  reason: 'listed_host',
                }),
              },
            }],
          }), { status: 200 });
        }
        if (stage === 'llm') await slow();
        return new Response(JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ guide: 'suspicious_link' }) } }],
        }), { status: 200 });
      },
    },
  };
  function message(name, digits) {
    const id = `${digits}@c.us`;
    return {
      id: `message-${name}`, from: id, type: 'chat',
      body: 'https://malicious-block-test.invalid/login',
      async forward() { events.push('forward'); },
      getContact: async () => ({ id, pushname: name, isMyContact: false }),
      getChat: async () => ({ id, name }),
    };
  }
  try {
    const a = handleWaMessage(message('A', '85290001111'), deps);
    await ready;
    bStarted = performance.now();
    const b = handleWaMessage(message('B', '85290002222'), {
      ...deps,
      operator: null,
      maskClient: {
        async maskMessages(messages) {
          return { messages: messages.map(() => ({ spans: [] })) };
        },
      },
    });
    const results = await Promise.all([a, b]);
    await Promise.all(results.map((result) => result.explanation));
    const totalMs = performance.now() - start;
    return { archiveLatency, archivedWhilePending, events, totalMs, throughput: 2000 / totalMs };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

module.exports = { measureGuidedLatency };
