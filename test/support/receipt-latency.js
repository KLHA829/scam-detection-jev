'use strict';

const { performance } = require('node:perf_hooks');
const { handleWaMessage } = require('../../whatsapp-bot');
const { stripBotPrefix } = require('../../lib/core/bot-message');
const { createActionPacer } = require('../../lib/core/action-pacer');

async function measureReceiptLatency({ maskFails = true, archiveFails = false } = {}) {
  const events = [];
  const notices = [];
  const guides = [];
  const prompts = [];
  let maskPending = false;
  let bArchivedWhileMaskPending = false;
  let started;
  const maskStarted = new Promise((resolve) => { started = resolve; });
  let releaseMask;
  const maskGate = new Promise((resolve) => { releaseMask = resolve; });
  let archiveLatency;
  const transport = {
    getSelfWid: () => 'self@c.us',
    async sendText(_wid, text) {
      const body = stripBotPrefix(text);
      if (body.startsWith('AI 點睇')) {
        guides.push(text);
        return { id: `guide-${guides.length}` };
      }
      const name = text.includes('邊個：Local A') ? 'A' : 'B';
      events.push(`${name}:receipt`);
      notices.push(text);
      if (name === 'B') releaseMask();
      return { id: `out-${notices.length}` };
    },
    async archiveChat(chat) {
      const name = chat.name;
      events.push(`${name}:archive`);
      if (name === 'B') {
        archiveLatency = performance.now() - bStarted;
        bArchivedWhileMaskPending = maskPending;
      }
      if (name === 'A' && archiveFails) throw new Error('archive unavailable');
    },
  };
  const maskSeen = new Map();
  const deps = {
    transport,
    pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
    env: { CONTEXT_LLM_ENABLED: '0', LLM_REVIEW_COOLDOWN_MS: '0', BLOCK_ENABLED: 'false' },
    maskClient: {
      async maskMessages(messages) {
        const key = messages[0] || '';
        const count = (maskSeen.get(key) || 0) + 1;
        maskSeen.set(key, count);
        if (count === 1) {
          return { messages: messages.map(() => ({ spans: [] })) };
        }
        if (key.includes('chat A')) {
          events.push('A:mask-started');
          maskPending = true;
          started();
          await maskGate;
          maskPending = false;
          events.push('A:mask-resolved');
        }
        if (maskFails) throw new Error('mask unavailable');
        return { messages: messages.map(() => ({ spans: [] })) };
      },
    },
    llmReview: {
      enabled: true,
      apiUrl: 'http://llm.test/v1',
      async fetchImpl(_url, opts) {
        const parsed = JSON.parse(opts.body);
        const sys = parsed.messages.find((m) => m.role === 'system').content;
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
        prompts.push(parsed);
        return new Response(JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ guide: 'suspicious_link' }) } }],
        }), { status: 200 });
      },
    },
  };
  function message(name, digits) {
    const id = `${digits}@c.us`;
    return {
      from: id,
      type: 'chat',
      body: `chat ${name} https://malicious-block-test.invalid/login`,
      getContact: async () => ({ id, pushname: `Local ${name}`, isMyContact: false }),
      getChat: async () => ({ id, name }),
    };
  }
  const a = handleWaMessage(message('A', '85290001111'), deps);
  await maskStarted;
  const bStarted = performance.now();
  const b = handleWaMessage(message('B', '85290002222'), deps);
  const results = await Promise.all([a, b]);
  await Promise.all(results.map((result) => result.explanation));
  return { archiveLatency, bArchivedWhileMaskPending, events, notices, guides, prompts };
}

module.exports = { measureReceiptLatency };
