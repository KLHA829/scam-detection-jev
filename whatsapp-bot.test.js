'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { extractDigits } = require('./lib/lid');
const { isLidId, phoneLookupId, phoneFromLidMapping, resolveRealNumber } = require('./lib/lid');
const { shouldIgnoreMessage, isOfficialWhatsAppId } = require('./lib/filters');
const { matchObviousScam } = require('./lib/link-rules');
const { applyBlockPolicy } = require('./lib/block-policy');
const { JevlikeClient, resolveMaskUrl } = require('./lib/jevlike-client');
const { processIncomingMessage } = require('./lib/handle-incoming');
const {
  handleWaMessage,
  main,
  attachHandlers: attachBotHandlers,
  createGracefulShutdown,
  runStartupPreflight,
  resolveInboundMaxConcurrency,
  createConcurrencyLimiter,
  DEFAULT_INBOUND_MAX_CONCURRENCY,
} = require('./whatsapp-bot');
const { createActionPacer } = require('./lib/action-pacer');
const { createRecentContext } = require('./lib/context-llm');
const { createOperatorState } = require('./lib/operator-mode');
const { createReviewQueue } = require('./lib/review-queue');
const { llmChatResponse } = require('./test/support/test-llm');
const { createStubJevlikeClient } = require('./stub-jevlike');

describe('phone digits', () => {
  it('strips plus, spaces, and 00 prefix', () => {
    assert.equal(extractDigits('+852 6123 4567'), '85261234567');
    assert.equal(extractDigits('00886123456789'), '886123456789');
  });
});

describe('LID handling', () => {
  it('detects @lid ids and never treats LID user digits as a ready phone', () => {
    assert.equal(isLidId('27028229202012@lid'), true);
    assert.equal(isLidId('85261234567@c.us'), false);
  });

  it('extracts real numbers from mappings and skips @lid values', () => {
    assert.equal(
      extractDigits(phoneFromLidMapping({ pn: '85261234567@c.us' })),
      '85261234567',
    );
    assert.equal(phoneFromLidMapping({ pn: '27028229202012@lid' }), null);
    assert.equal(
      phoneFromLidMapping({
        _serialized: '27028229202012@lid',
        user: '27028229202012',
        server: 'lid',
      }),
      null,
    );
    assert.equal(
      phoneFromLidMapping({
        _serialized: '27028229202012@lid',
        user: '27028229202012',
        server: 'lid',
        pn: '85261234567@c.us',
      }),
      '85261234567@c.us',
    );
  });

  it('resolveRealNumber does not use LID digits when lookup fails', async () => {
    const unresolved = await resolveRealNumber(
      { resolveLidMappings: async () => null },
      '27028229202012@lid',
      null,
    );
    assert.equal(unresolved.unresolvedLid, true);
    assert.equal(unresolved.digits, null);

    const resolved = await resolveRealNumber(
      { resolveLidMappings: async () => [{ pn: '+85261234567' }] },
      '27028229202012@lid',
      null,
    );
    assert.equal(resolved.unresolvedLid, false);
    assert.equal(resolved.digits, '85261234567');
    assert.notEqual(resolved.digits, '27028229202012');
  });

  it('keeps a known phone jid when the other id is a LID', async () => {
    assert.equal(phoneLookupId('27028229202012@lid', '85260001111@c.us'), '85260001111@c.us');
    assert.equal(phoneLookupId('85260001111@c.us', '27028229202012@lid'), '85260001111@c.us');
    assert.equal(phoneLookupId('27028229202012@lid', '888@lid'), '27028229202012@lid');
    const resolved = await resolveRealNumber(
      {
        async resolveLidMappings() {
          throw new Error('phone jid should not need a lookup');
        },
      },
      '85260001111@c.us',
      {
        number: '27028229202012',
        id: { user: '27028229202012', server: 'lid', _serialized: '27028229202012@lid' },
      },
    );
    assert.equal(resolved.digits, '85260001111');
    assert.equal(resolved.unresolvedLid, false);
  });
});

describe('filters', () => {
  it('ignores fromMe, groups, notifications, isMe, and official WhatsApp chats', () => {
    assert.equal(shouldIgnoreMessage({ fromMe: true }).ignore, true);
    assert.equal(shouldIgnoreMessage({ isGroup: true }).ignore, true);
    assert.equal(shouldIgnoreMessage({ isMe: true }).ignore, true);
    assert.equal(shouldIgnoreMessage({ type: 'notification' }).ignore, true);
    assert.equal(shouldIgnoreMessage({ type: 'e2e_notification' }).reason, 'notification');
    assert.equal(
      shouldIgnoreMessage({ chatId: 'status@broadcast' }).reason,
      'official_whatsapp',
    );
    assert.equal(
      shouldIgnoreMessage({ chatId: '0@c.us' }).reason,
      'official_whatsapp',
    );
    assert.equal(
      shouldIgnoreMessage({ from: '0@s.whatsapp.net' }).reason,
      'official_whatsapp',
    );
    assert.equal(isOfficialWhatsAppId('85260000000@c.us'), false);
    assert.equal(
      shouldIgnoreMessage({
        type: 'chat',
        pushName: 'WhatsApp Security',
        contactName: 'WhatsApp',
        chatId: '85260000000@c.us',
      }).ignore,
      false,
    );
    assert.equal(shouldIgnoreMessage({ type: 'chat' }).ignore, false);
  });
});

describe('heuristics', () => {
  it('hard-hits only link rules, not phrase tropes', () => {
    assert.equal(matchObviousScam('您的驗證碼即將過期，請立即回覆').hit, false);
    assert.equal(matchObviousScam('請把驗證碼發給我').hit, false);
    assert.equal(matchObviousScam('請用轉數快立即轉帳到此帳戶').hit, false);
    assert.equal(matchObviousScam('轉數快立即轉帳俾我').hit, false);
    assert.equal(matchObviousScam('新聞：有騙徒要求用轉數快立即轉帳').hit, false);
    assert.equal(matchObviousScam('WhatsApp 官方通知：否則封號').hit, false);
    assert.equal(matchObviousScam('WhatsApp official will ban this account').hit, false);
    assert.equal(matchObviousScam('WhatsApp 官方 bank 通知').hit, false);
    assert.equal(matchObviousScam('Send USDT to this wallet address now').hit, false);
    assert.equal(matchObviousScam('新聞：騙徒叫人 send USDT to this wallet').hit, false);
    assert.equal(matchObviousScam('順豐包裹清關費 http://bit.ly/x').hit, false);
    assert.equal(matchObviousScam('您的驗證碼即將過期，請到櫃檯').hit, false);
    assert.equal(matchObviousScam('您的驗證碼即將過期 https://example.com/pay').hit, false);
    assert.equal(
      matchObviousScam('登入 https://whatsapp-secure.com/login').id,
      'lookalike_domain',
    );
    assert.equal(
      matchObviousScam('請提供驗證碼 https://bit.ly/fee').hit,
      false,
    );
    assert.equal(
      matchObviousScam('順豐包裹清關 https://www.sf-express.com/hk').hit,
      false,
    );
    assert.equal(
      matchObviousScam('順豐包裹清關 https://hkt.sf-express.com/hk').hit,
      false,
    );
    assert.equal(
      matchObviousScam(
        `順豐包裹清關 ${'。'.repeat(120)} https://bit.ly/later`,
      ).hit,
      false,
    );
    assert.equal(
      matchObviousScam(
        '順豐包裹清關 https://www.sf-express.com/hk 同埋 http://bit.ly/fee',
      ).hit,
      false,
    );
    assert.equal(matchObviousScam('驗證碼過期，切勿提供給他人').hit, false);
  });

  it('does not fire on ordinary chat', () => {
    assert.equal(matchObviousScam('今晚食飯嗎？我轉帳比你 AA').hit, false);
    assert.equal(matchObviousScam('ok thanks').hit, false);
  });

  it('can be disabled via env', () => {
    const text = '登入 https://whatsapp-secure.com/login';
    assert.equal(matchObviousScam(text).hit, true);
    assert.equal(matchObviousScam(text, { HEURISTIC_ENABLED: 'false' }).hit, false);
  });
});

describe('applyBlockPolicy upgrades', () => {
  it('only malicious_host upgrades an AI-confirmed archive to auto-block for unsaved contacts', () => {
    const lookalike = { hit: true, id: 'lookalike_domain', archiveReason: null };
    const notBlocked = applyBlockPolicy({ action: 'archive', archiveReason: 'llm_review_scam' }, {
      savedContact: false,
      heuristic: lookalike,
    });
    assert.equal(notBlocked.action, 'archive');

    const malicious = { hit: true, id: 'malicious_host', archiveReason: null };
    const blocked = applyBlockPolicy({ action: 'archive', archiveReason: 'llm_review_scam' }, {
      savedContact: false,
      heuristic: malicious,
    });
    assert.equal(blocked.action, 'block');
    assert.equal(blocked.contactName, '封鎖·惡意域名');
  });
});

describe('JevlikeClient mask config', () => {
  it('keeps a usable mask URL and timeout', () => {
    assert.equal(
      resolveMaskUrl('http://127.0.0.1:8766/v1'),
      'http://127.0.0.1:8766/v1/mask',
    );
    assert.equal(
      resolveMaskUrl('http://127.0.0.1:8766'),
      'http://127.0.0.1:8766/v1/mask',
    );
    const client = new JevlikeClient({
      fetchImpl: async () => new Response('{}'),
      timeoutMs: 0,
    });
    assert.equal(client.timeoutMs, 30000);
    const fromEnv = new JevlikeClient({
      fetchImpl: async () => new Response('{}'),
      env: { JEVLIKE_TIMEOUT_MS: 'nope' },
    });
    assert.equal(fromEnv.timeoutMs, 30000);
  });
});

describe('processIncomingMessage', () => {
  it('skips groups before masking', async () => {
    let masked = false;
    const out = await processIncomingMessage(
      { isGroup: true, body: 'hi', chatId: 'g' },
      {
        maskClient: {
          async maskMessages() {
            masked = true;
            return { messages: [{ spans: [] }] };
          },
        },
      },
    );
    assert.equal(out.ignored, true);
    assert.equal(masked, false);
  });

  it('skips a message with no chat id before masking or any write', async () => {
    let masked = false;
    let archived = false;
    const out = await processIncomingMessage(
      { body: 'hi', savedContact: false },
      {
        maskClient: {
          async maskMessages() {
            masked = true;
            return { messages: [{ spans: [] }] };
          },
        },
        archiveChat: async () => {
          archived = true;
        },
      },
    );
    assert.deepEqual(out, { ignored: true, reason: 'no_chat_id' });
    assert.equal(masked, false);
    assert.equal(archived, false);
  });

  it('archives via callback when LLM says scam', async () => {
    const { primaryPathDeps, scamLlmFetch } = require('./test/support/test-llm');
    const reasons = [];
    const out = await processIncomingMessage(
      {
        type: 'chat',
        body: '今晚食飯嗎',
        chatId: '85261234567@c.us',
        savedContact: false,
        messageId: 'm1',
      },
      primaryPathDeps({
        fetchImpl: scamLlmFetch(),
        resolveNumber: async () => ({
          digits: '85261234567',
          unresolvedLid: false,
        }),
        archiveChat: async (reason) => {
          reasons.push(reason);
        },
      }),
    );
    assert.equal(out.ignored, false);
    assert.equal(out.decision.action, 'archive');
    assert.equal(out.decision.archiveReason, 'llm_review_scam');
    assert.deepEqual(reasons, ['llm_review_scam']);
  });

  it('does not archive when mask fails for local unsaved', async () => {
    const reasons = [];
    const out = await processIncomingMessage(
      {
        type: 'chat',
        body: 'hello',
        chatId: '852@c.us',
        savedContact: false,
      },
      {
        maskClient: {
          async maskMessages() {
            throw new Error('mask timeout');
          },
        },
        llmReview: { enabled: true, apiUrl: 'http://llm.test/v1', fetchImpl: async () => { throw new Error('no'); } },
        resolveNumber: async () => ({
          digits: '85261234567',
          unresolvedLid: false,
        }),
        archiveChat: async (reason) => reasons.push(reason),
      },
    );
    assert.equal(out.decision.action, 'ignore');
    assert.deepEqual(reasons, []);
  });

  it('does not archive an unsaved non-local number when LLM says not_scam', async () => {
    const { primaryPathDeps, notScamLlmFetch } = require('./test/support/test-llm');
    const reasons = [];
    const out = await processIncomingMessage(
      {
        type: 'chat',
        body: 'Hi',
        chatId: '14155550123@c.us',
        savedContact: false,
        messageId: 'foreign-hi',
      },
      primaryPathDeps({
        fetchImpl: notScamLlmFetch(),
        resolveNumber: async () => ({
          digits: '14155550123',
          unresolvedLid: false,
        }),
        archiveChat: async (reason) => reasons.push(reason),
      }),
    );
    assert.equal(out.decision.action, 'ignore');
    assert.equal(out.decision.archiveReason, null);
    assert.deepEqual(reasons, []);
  });
});

describe('mask cache reuse through WhatsApp orchestration', () => {
  function reviewAndGuideFetch(prompts) {
    return async (_url, options) => {
      prompts.push(JSON.parse(options.body));
      if (prompts.at(-1).messages[0].content.includes('Cantonese')) {
        return new Response(JSON.stringify({ choices: [{ message: { content: '{"guide":"verification_code"}' } }] }));
      }
      return llmChatResponse({
        action: 'archive',
        pitch: false,
        strong: true,
        confidence: 0.95,
        reason: 'otp request',
      })();
    };
  }

  function harness(chatId, prior, current, prompts) {
    const recentContext = createRecentContext();
    recentContext.push(chatId, prior, { messageId: 'prior-inbound' });
    const batches = [];
    const stubMaskClient = createStubJevlikeClient();
    const sent = [];
    const events = [];
    const transport = {
      getSelfWid: () => 'me@c.us',
      async sendText(_wid, payload) {
        sent.push(payload);
        return { id: `sent-${sent.length}` };
      },
      async sendPoll(_wid, payload) {
        sent.push(payload);
        return { id: `sent-${sent.length}` };
      },
      async archiveChat() {
        events.push('archive');
      },
    };
    const chat = {
      id: chatId,
      isGroup: false,
    };
    const contact = {
      id: chatId,
      number: chatId.split('@')[0],
      isMyContact: false,
      isMe: false,
      pushname: 'Stranger',
    };
    const msg = {
      from: chatId,
      type: 'chat',
      body: current,
      id: 'current-inbound',
      async getChat() {
        return chat;
      },
      async getContact() {
        return contact;
      },
      async forward() {
        events.push('forward');
      },
    };
    const deps = {
      transport,
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
      recentContext,
      env: { LLM_REVIEW_COOLDOWN_MS: '0', LLM_REVIEW_MIN_CONFIDENCE: '0.7' },
      maskClient: {
        async maskMessages(messages) {
          batches.push([...messages]);
          return stubMaskClient.maskMessages(messages);
        },
      },
      llmReview: {
        enabled: true,
        apiUrl: 'http://llm.test/v1',
        fetchImpl: reviewAndGuideFetch(prompts),
      },
    };
    return { batches, sent, events, msg, deps };
  }

  function assertBodiesMaskedOnce(batches, prompts, prior, current) {
    assert.deepEqual(batches, [[prior, current], []]);
    assert.equal(prompts.length, 2);
    for (const prompt of prompts) {
      const serialized = JSON.stringify(prompt);
      assert.equal(serialized.includes('91234567'), false);
      assert.equal(serialized.includes('陳大文'), false);
      assert.match(serialized, /<NAME_1>/);
    }
  }

  it('masks each body once across context review and the automatic action receipt', async () => {
    const chatId = '85260009999@c.us';
    const prior = '我係陳大文 電話 91234567';
    const current = '請把驗證碼發給我';
    const prompts = [];
    const { batches, sent, events, msg, deps } = harness(chatId, prior, current, prompts);
    const out = await handleWaMessage(msg, {
      ...deps,
      operator: { mode: () => 'auto', awaitingChoice: () => false },
      reviewQueue: null,
    });
    assert.equal(out.decision.action, 'archive');
    assert.equal(out.archived, true);
    assert.deepEqual(events, ['archive']);
    await out.explanation;
    assertBodiesMaskedOnce(batches, prompts, prior, current);
    assert.equal(sent.length, 2);
    assert.match(String(sent[0]), /已收埋對話，未封鎖/);
    assert.match(String(sent[0]), /已封存.*取消封存/);
    assert.match(sent[1], /AI 點睇.*可能.*驗證碼/);
  });

  it('masks each body once across context review and the guided review card', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mask-cache-guided-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const chatId = '85260009998@c.us';
    const prior = '我係陳大文 電話 91234567';
    const current = '請把驗證碼發給我';
    const prompts = [];
    const { batches, sent, events, msg, deps } = harness(chatId, prior, current, prompts);
    const out = await handleWaMessage(msg, {
      ...deps,
      operator: createOperatorState({
        env: { OPERATOR_MODE: 'guided' },
        filePath: path.join(dir, 'mode.json'),
      }),
      reviewQueue: createReviewQueue({ filePath: path.join(dir, 'queue.json') }),
    });
    assert.equal(out.deferred, true);
    assert.equal(out.decision.action, 'archive');
    assert.deepEqual(events, []);
    await out.explanation;
    assertBodiesMaskedOnce(batches, prompts, prior, current);
    assert.equal(sent.length, 3);
    assert.match(sent[0], /^🤖 先停一停/);
    assert.match(sent[1].name, /點處理/);
    assert.match(sent[2], /AI 點睇.*可能.*驗證碼/);
  });
});

describe('attachHandlers cross-account re-pair isolation', () => {
  function makeEmitterTransport(initialWid) {
    const handlers = new Map();
    let wid = initialWid;
    return {
      on(event, fn) {
        const list = handlers.get(event) || [];
        list.push(fn);
        handlers.set(event, list);
      },
      emit(event, ...args) {
        for (const fn of handlers.get(event) || []) fn(...args);
      },
      setSelfWid(next) {
        wid = next;
      },
      getSelfWid() {
        return wid;
      },
    };
  }

  it('clears recentContext when returning to qr after an active account', () => {
    const { attachHandlers } = require('./whatsapp-bot');
    const transport = makeEmitterTransport('85211111111@c.us');
    const recentContext = createRecentContext({ limit: 6 });
    attachHandlers(transport, { recentContext });

    transport.emit('ready');
    recentContext.push('85260009999@c.us', 'first msg to account A');
    recentContext.push('85260009999@c.us', 'second msg to account A');
    assert.equal(recentContext.firstContact('85260009999@c.us'), false);

    transport.emit('qr', 'new-qr-code');
    recentContext.push('85260009999@c.us', 'first msg to account B');
    assert.equal(recentContext.firstContact('85260009999@c.us'), true);
  });

  it('closes the previous account\'s review cards on re-pair so reminders never show them to the new account', async (t) => {
    const { attachHandlers } = require('./whatsapp-bot');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repair-review-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
    const old = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
    const card = (pollId) => ({ pollId, messageId: `dm-${pollId}`, chatId: 'x@c.us', listName: '陳生', digits: '+852 9123 4567', createdAt: old });
    const deps = (name) => ({
      maskClient: createStubJevlikeClient(),
      llmReview: { enabled: true, apiUrl: 'http://llm.test/v1', fetchImpl: llmChatResponse({ action: 'no_action', confidence: 0.99 }) },
      operator: createOperatorState({ env: { OPERATOR_MODE: 'guided' }, filePath: path.join(dir, `${name}-mode.json`) }),
      reviewQueue: createReviewQueue({ filePath: path.join(dir, `${name}-queue.json`) }),
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
      recentContext: createRecentContext({ limit: 6 }),
    });
    const withSends = (transport) => {
      const sent = [];
      transport.sendText = async (_wid, body) => { sent.push(body); };
      transport.sendPoll = async () => { sent.push('poll'); return `p-${sent.length}`; };
      return sent;
    };

    // Same account: the overdue card is reminded.
    const same = deps('same');
    same.reviewQueue.add(card('a'));
    const t1 = makeEmitterTransport('85211111111@c.us');
    const sent1 = withSends(t1);
    attachHandlers(t1, same);
    t1.emit('ready');
    await settle();
    assert.equal(sent1.some((body) => /陳生/.test(String(body))), true);

    // Another account linked without a QR in between: closed, nothing sent.
    const switched = deps('switched');
    const t2 = makeEmitterTransport('85211111111@c.us');
    const sent2 = withSends(t2);
    attachHandlers(t2, switched);
    t2.emit('ready');
    await settle();
    switched.reviewQueue.add(card('b'));
    t2.setSelfWid('85222222222@c.us');
    t2.emit('ready');
    await settle();
    assert.equal(switched.reviewQueue.get('b').voidReason, 'account_changed');
    assert.equal(switched.reviewQueue.consume('b'), null);
    assert.deepEqual(sent2, []);

    // Logged out to QR, then re-paired.
    const relinked = deps('relinked');
    const t3 = makeEmitterTransport('85211111111@c.us');
    const sent3 = withSends(t3);
    attachHandlers(t3, relinked);
    t3.emit('ready');
    await settle();
    relinked.reviewQueue.add(card('c'));
    t3.emit('qr', 'new-qr-code');
    t3.setSelfWid('85222222222@c.us');
    t3.emit('ready');
    await settle();
    assert.equal(relinked.reviewQueue.get('c').voidReason, 'account_changed');
    assert.deepEqual(sent3, []);

    // Logged out to QR and the same account linked again: the card is open and reminded again.
    const back = deps('back');
    const t4 = makeEmitterTransport('85211111111@c.us');
    const sent4 = withSends(t4);
    attachHandlers(t4, back);
    t4.emit('ready');
    await settle();
    back.reviewQueue.add({ ...card('d'), reminders: 99, remindedAt: new Date().toISOString() });
    t4.emit('qr', 'new-qr-code');
    t4.emit('qr', 'refreshed-qr-code');
    assert.equal(back.reviewQueue.get('d').heldFor, '85211111111@c.us');
    assert.deepEqual(back.reviewQueue.findOpenReview(), []);
    t4.emit('ready');
    await settle();
    assert.equal(back.reviewQueue.get('d').heldFor, undefined);
    assert.equal(back.reviewQueue.get('d').resolved, undefined);
    // The poll sent before the logout is dead in the bridge, so it is re-sent despite the cap and interval.
    assert.equal(back.reviewQueue.get('d').repoll, undefined);
    assert.equal(back.reviewQueue.get('d').reminders, 99);
    assert.deepEqual(sent4.slice(-2).map((body) => (body === 'poll' ? body : /陳生/.test(String(body)))), [true, 'poll']);

    // A reminder already queued when another account links is dropped.
    back.reviewQueue.holdOpenReviews('85299999999@c.us');
    assert.equal(back.reviewQueue.noteReviewReminder('d'), null);

    // The hold survives a restart while logged out, so another account still never sees the card.
    const restarted = deps('back');
    const t5 = makeEmitterTransport('85222222222@c.us');
    const sent5 = withSends(t5);
    restarted.reviewQueue.add(card('e'));
    restarted.reviewQueue.holdOpenReviews('85211111111@c.us');
    attachHandlers(t5, restarted);
    t5.emit('ready');
    await settle();
    assert.equal(restarted.reviewQueue.get('e').voidReason, 'account_changed');
    assert.deepEqual(sent5, []);

    // A hold that could not be saved is retried with its cut-off: cards created later stay open.
    const late = createReviewQueue({ filePath: path.join(dir, 'late-queue.json') });
    late.add(card('old'));
    late.add({ ...card('new'), createdAt: new Date().toISOString() });
    late.holdOpenReviews('85211111111@c.us', Date.now() - 60 * 1000);
    assert.equal(late.releaseHeldReviews('85222222222@c.us'), 1);
    assert.equal(late.get('old').voidReason, 'account_changed');
    assert.equal(late.get('new').resolved, undefined);
  });

  it('clears recentContext when ready fires for a different account without qr', () => {
    const { attachHandlers } = require('./whatsapp-bot');
    const transport = makeEmitterTransport('85211111111@c.us');
    const recentContext = createRecentContext({ limit: 6 });
    attachHandlers(transport, { recentContext });

    transport.emit('ready');
    recentContext.push('85260009999@c.us', 'first msg to account A');
    recentContext.push('85260009999@c.us', 'second msg to account A');
    assert.equal(recentContext.firstContact('85260009999@c.us'), false);

    transport.setSelfWid('85222222222@c.us');
    transport.emit('ready');
    recentContext.push('85260009999@c.us', 'first msg to account B');
    assert.equal(recentContext.firstContact('85260009999@c.us'), true);
  });

  it('clears a stranded unanswered setup poll when re-pairing so ready can re-send setup', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repair-setup-poll-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const { attachHandlers } = require('./whatsapp-bot');
    const transport = makeEmitterTransport('85211111111@c.us');
    const operator = createOperatorState({
      env: {},
      filePath: path.join(dir, 'mode.json'),
    });
    operator.setAccount(transport.getSelfWid());
    operator.rememberSetupPoll('old-poll-id');
    assert.equal(operator.needsSetup(), false);

    attachHandlers(transport, { operator });
    transport.emit('ready');
    assert.equal(operator.setupPollId(), 'old-poll-id');

    transport.emit('qr', 'new-qr-code');
    assert.equal(operator.setupPollId(), null);
    assert.equal(operator.needsSetup(), true);
  });

  it('keeps an already-chosen mode poll on re-pair and does not block QR when clearSetupPoll throws', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repair-chosen-mode-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const { attachHandlers } = require('./whatsapp-bot');

    const transport1 = makeEmitterTransport('85211111111@c.us');
    const operator = createOperatorState({
      env: {},
      filePath: path.join(dir, 'mode.json'),
    });
    operator.setAccount(transport1.getSelfWid());
    operator.rememberSetupPoll('chosen-poll-id');
    operator.choose('auto');
    attachHandlers(transport1, { operator });
    transport1.emit('ready');
    transport1.emit('qr', 'relink-qr');
    assert.equal(operator.setupPollId(), null);
    transport1.emit('ready');
    assert.equal(operator.setupPollId(), 'chosen-poll-id');
    assert.equal(operator.needsSetup(), false);

    const transport2 = makeEmitterTransport('85211111111@c.us');
    const recentContext = createRecentContext({ limit: 6 });
    attachHandlers(transport2, {
      recentContext,
      operator: {
        pinned: () => false,
        choose: () => null,
        rememberSetupPoll: () => null,
        rememberReconfigurePoll: () => null,
        clearSetupPoll: () => {
          throw new Error('EACCES: read-only');
        },
      },
    });
    transport2.emit('ready');
    recentContext.push('85260009999@c.us', 'msg 1');
    recentContext.push('85260009999@c.us', 'msg 2');
    assert.doesNotThrow(() => transport2.emit('qr', 'new-qr-code'));
    recentContext.push('85260009999@c.us', 'fresh msg');
    assert.equal(recentContext.firstContact('85260009999@c.us'), true);
  });

  it('persists recentContext across same-account restart and clears it on cross-restart logout or account switch', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'persist-ctx-restart-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const filePath = path.join(dir, 'recent-context.json');
    const { attachHandlers } = require('./whatsapp-bot');

    // Run 1: account A receives two turns, then experiences an ordinary disconnect (must NOT clear).
    const t1 = makeEmitterTransport('85211111111@c.us');
    const ctx1 = createRecentContext({ limit: 6, filePath });
    attachHandlers(t1, { recentContext: ctx1 });
    t1.emit('ready');
    ctx1.push('85260009999@c.us', 'turn 1', { messageId: 'm1' });
    ctx1.push('85260009999@c.us', 'turn 2', { messageId: 'm2' });
    t1.emit('disconnected', 'disconnected');
    t1.emit('disconnected', 'bridge_error');
    assert.equal(ctx1.firstContact('85260009999@c.us'), false);

    // Run 2: restart with SAME account A -> context survives.
    const t2 = makeEmitterTransport('85211111111@c.us');
    const ctx2 = createRecentContext({ limit: 6, filePath });
    attachHandlers(t2, { recentContext: ctx2 });
    t2.emit('ready');
    assert.equal(ctx2.firstContact('85260009999@c.us'), false);
    assert.deepEqual(ctx2.recent('85260009999@c.us').map((x) => x.body), ['turn 1', 'turn 2']);

    // Run 3: restart and account B connects -> persisted context is cleared on memory and disk.
    const t3 = makeEmitterTransport('85222222222@c.us');
    const ctx3 = createRecentContext({ limit: 6, filePath });
    attachHandlers(t3, { recentContext: ctx3 });
    t3.emit('ready');
    assert.equal(ctx3.recent('85260009999@c.us').length, 0);
    assert.equal(ctx3.accountId(), '85222222222@c.us');
    ctx3.push('85260007777@c.us', 'account B turn 1', { messageId: 'b1' });
    ctx3.push('85260007777@c.us', 'account B turn 2', { messageId: 'b2' });

    // Run 4: restart and QR fires (logged out while stopped) -> persisted context is cleared.
    const t4 = makeEmitterTransport('85222222222@c.us');
    const ctx4 = createRecentContext({ limit: 6, filePath });
    attachHandlers(t4, { recentContext: ctx4 });
    t4.emit('qr', 're-pair-qr');
    assert.equal(ctx4.hasChats(), false);
    assert.equal(ctx4.accountId(), null);
    assert.equal(createRecentContext({ limit: 6, filePath }).hasChats(), false);

    // Run 5: logged_out disconnect while running clears persisted context immediately.
    const t5 = makeEmitterTransport('85233333333@c.us');
    const ctx5 = createRecentContext({ limit: 6, filePath });
    attachHandlers(t5, { recentContext: ctx5 });
    t5.emit('ready');
    ctx5.push('85260005555@c.us', 'account C turn 1');
    t5.emit('disconnected', 'logged_out');
    assert.equal(ctx5.hasChats(), false);
    assert.equal(createRecentContext({ limit: 6, filePath }).hasChats(), false);
  });

  it('does not send a duplicate setup poll or wipe guided mode on ready after a transient startup read failure', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'transient-operator-ready-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const { attachHandlers } = require('./whatsapp-bot');
    const filePath = path.join(dir, 'operator-mode.json');
    const owner = '85211111111@c.us';
    fs.writeFileSync(filePath, JSON.stringify({
      version: 2, byAccount: { [owner]: { mode: 'guided', setupPollId: 'saved-poll-1' } },
    }));

    let failCount = 1;
    const origReadFileSync = fs.readFileSync;
    t.after(() => {
      fs.readFileSync = origReadFileSync;
    });
    fs.readFileSync = function patchedRead(target, ...rest) {
      if (failCount > 0 && target === filePath) {
        failCount -= 1;
        const err = new Error('EBUSY: resource busy or locked');
        err.code = 'EBUSY';
        throw err;
      }
      return origReadFileSync.call(this, target, ...rest);
    };

    const pollsSent = [];
    const transport = makeEmitterTransport('85211111111@c.us');
    transport.sendText = async () => ({ id: 'txt-1' });
    transport.sendPoll = async (_wid, poll) => {
      pollsSent.push(poll);
      return { id: 'dup-poll-999' };
    };

    const operator = createOperatorState({ env: {}, filePath });
    attachHandlers(transport, { operator });
    transport.emit('ready');
    await new Promise((resolve) => setTimeout(resolve, 30));

    assert.equal(pollsSent.length, 0);
    assert.equal(operator.mode(), 'guided');
    assert.equal(operator.setupPollId(), 'saved-poll-1');
    const onDisk = JSON.parse(origReadFileSync.call(fs, filePath, 'utf8')).byAccount[owner];
    assert.equal(onDisk.mode, 'guided');
    assert.equal(onDisk.setupPollId, 'saved-poll-1');
  });

  it('writes a private self-contained QR pairing page on qr and removes it on ready', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qr-pairing-page-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const { attachHandlers } = require('./whatsapp-bot');
    const outPath = path.join(dir, 'nested', 'qr.html');
    const transport = makeEmitterTransport('85211111111@c.us');
    attachHandlers(transport, { env: { WA_QR_OUT_PATH: outPath } });

    transport.emit('qr', 'first-pairing-payload');
    assert.equal(fs.existsSync(outPath), true);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(outPath).mode & 0o777, 0o600);
    }
    const first = fs.readFileSync(outPath, 'utf8');
    assert.match(first, /<svg /);
    assert.doesNotMatch(first, /https?:\/\//);
    assert.doesNotMatch(first, /<script|<link/i);
    assert.doesNotMatch(first, /first-pairing-payload/);

    transport.emit('qr', 'refreshed-pairing-payload');
    const refreshed = fs.readFileSync(outPath, 'utf8');
    assert.notEqual(refreshed, first);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(outPath).mode & 0o777, 0o600);
    }

    transport.emit('ready');
    assert.equal(fs.existsSync(outPath), false);
  });

  it('writes SVG when WA_QR_OUT_PATH ends in .svg and survives write failures', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qr-pairing-svg-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const { attachHandlers } = require('./whatsapp-bot');
    const svgPath = path.join(dir, 'qr.svg');
    const transport = makeEmitterTransport('85211111111@c.us');
    attachHandlers(transport, { env: { WA_QR_OUT_PATH: svgPath } });
    transport.emit('qr', 'svg-pairing-payload');
    const svg = fs.readFileSync(svgPath, 'utf8');
    assert.match(svg, /^<\?xml /);
    assert.match(svg, /<svg /);
    assert.doesNotMatch(svg, /<html/i);
    transport.emit('ready');
    assert.equal(fs.existsSync(svgPath), false);

    const blocker = path.join(dir, 'not-a-directory');
    fs.writeFileSync(blocker, '');
    const failing = makeEmitterTransport('85222222222@c.us');
    attachHandlers(failing, { env: { WA_QR_OUT_PATH: path.join(blocker, 'qr.html') } });
    assert.doesNotThrow(() => failing.emit('qr', 'unwritable-pairing-payload'));
  });
});


describe('INBOUND_MAX_CONCURRENCY', () => {
  it('defaults and validates a positive integer', () => {
    assert.equal(resolveInboundMaxConcurrency({}), DEFAULT_INBOUND_MAX_CONCURRENCY);
    assert.equal(resolveInboundMaxConcurrency({ INBOUND_MAX_CONCURRENCY: '' }), 4);
    assert.equal(resolveInboundMaxConcurrency({ INBOUND_MAX_CONCURRENCY: ' 2 ' }), 2);
    for (const raw of ['0', '-1', '1.5', 'abc', '99999999999999999999999']) {
      assert.throws(
        () => resolveInboundMaxConcurrency({ INBOUND_MAX_CONCURRENCY: raw }),
        /INBOUND_MAX_CONCURRENCY/,
        raw,
      );
    }
  });

  it('rejects an invalid value during startup before connecting', async () => {
    let initialized = false;
    await assert.rejects(
      main({
        env: { LLM_REVIEW_ENABLED: 'false', INBOUND_MAX_CONCURRENCY: '0' },
        maskClient: {
          async health() { return { ok: true, pii_mask: true }; },
          async maskMessages() { return { messages: [{ spans: [] }] }; },
        },
        transport: { async initialize() { initialized = true; } },
      }),
      /INBOUND_MAX_CONCURRENCY/,
    );
    assert.equal(initialized, false);
  });

  it('limits active tasks in FIFO order and releases on failure', async () => {
    const limiter = createConcurrencyLimiter(2);
    assert.throws(() => createConcurrencyLimiter(0), /positive integer/);
    const releases = [];
    const started = [];
    const task = (name) => limiter.run(async () => {
      started.push(name);
      await new Promise((resolve) => releases.push(resolve));
      if (name === 'second') throw new Error('boom');
      return name;
    });
    const first = task('first');
    const second = task('second');
    const third = task('third');
    await Promise.resolve();
    assert.deepEqual(started, ['first', 'second']);
    assert.equal(limiter.active, 2);
    assert.equal(limiter.pending, 1);
    releases.shift()();
    await first;
    await Promise.resolve();
    assert.deepEqual(started, ['first', 'second', 'third']);
    releases.shift()();
    await assert.rejects(second, /boom/);
    await Promise.resolve();
    releases.shift()();
    assert.equal(await third, 'third');
    assert.equal(limiter.active, 0);
    assert.equal(limiter.pending, 0);
  });

  function makeInboundHarness() {
    const handlers = new Map();
    const pending = [];
    const transport = {
      name: 'test',
      getSelfWid: () => '85211111111@c.us',
      getSessionId: () => 'session-1',
      on(event, fn) {
        const list = handlers.get(event) || [];
        list.push(fn);
        handlers.set(event, list);
      },
      emit(event, ...args) {
        for (const fn of handlers.get(event) || []) {
          const value = fn(...args);
          if (event === 'message') pending.push(Promise.resolve(value));
        }
      },
      async sendText() { return { id: 'text-1' }; },
      async sendPoll() { return { id: 'poll-1' }; },
    };
    return { transport, pending };
  }

  function inboundMessage(chatId, body, id) {
    const chat = { id: chatId, isGroup: false };
    const contact = {
      id: chatId,
      number: chatId.split('@')[0],
      isMyContact: true,
      isMe: false,
      pushname: 'Saved',
      name: 'Saved',
    };
    return {
      id,
      from: chatId,
      chatId,
      type: 'chat',
      body,
      getChat: async () => chat,
      getContact: async () => contact,
    };
  }

  function inboundDeps(env, maskMessages) {
    return {
      env: {
        LLM_REVIEW_ENABLED: 'true',
        LLM_REVIEW_API_URL: 'http://llm.test/v1',
        LLM_REVIEW_COOLDOWN_MS: '0',
        LLM_REVIEW_MIN_CONFIDENCE: '0.7',
        CONTEXT_LLM_ENABLED: 'false',
        ...env,
      },
      maskClient: { maskMessages },
      llmReview: {
        enabled: true,
        apiUrl: 'http://llm.test/v1',
        fetchImpl: llmChatResponse({ action: 'no_action', confidence: 0.99 }),
      },
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
      recentContext: createRecentContext({ limit: 6 }),
    };
  }

  it('caps concurrent inbound reviews across chats', async () => {
    const { attachHandlers } = require('./whatsapp-bot');
    const { transport, pending } = makeInboundHarness();
    let active = 0;
    let maxActive = 0;
    attachHandlers(transport, inboundDeps({ INBOUND_MAX_CONCURRENCY: '2' }, async (messages) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      try {
        await new Promise((resolve) => setTimeout(resolve, 30));
        return { messages: messages.map(() => ({ spans: [] })) };
      } finally {
        active -= 1;
      }
    }));
    for (let i = 0; i < 6; i += 1) {
      transport.emit('message', inboundMessage(`8526000000${i}@c.us`, `hello ${i}`, `m-${i}`));
    }
    await Promise.all(pending);
    assert.equal(maxActive, 2);
  });

  it('does not let one chat backlog occupy concurrency slots from other chats', async () => {
    const { attachHandlers } = require('./whatsapp-bot');
    const { transport, pending } = makeInboundHarness();
    let releaseA;
    const aGate = new Promise((resolve) => { releaseA = resolve; });
    let timedOut = false;
    let timer;
    const aReleased = Promise.race([
      aGate,
      new Promise((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve();
        }, 300);
      }),
    ]);
    let bStarted = false;
    let active = 0;
    let maxActive = 0;
    attachHandlers(transport, inboundDeps({ INBOUND_MAX_CONCURRENCY: '2' }, async (messages) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      try {
        if (messages.some((text) => text.startsWith('b-'))) {
          bStarted = true;
          releaseA();
        } else {
          await aReleased;
        }
        return { messages: messages.map(() => ({ spans: [] })) };
      } finally {
        active -= 1;
      }
    }));
    const chatA = '85260001000@c.us';
    const chatB = '85260002000@c.us';
    for (let i = 0; i < 4; i += 1) {
      transport.emit('message', inboundMessage(chatA, `a-${i}`, `a-msg-${i}`));
    }
    transport.emit('message', inboundMessage(chatB, 'b-0', 'b-msg-0'));
    try {
      await Promise.all(pending);
    } finally {
      clearTimeout(timer);
    }
    assert.equal(timedOut, false);
    assert.equal(bStarted, true);
    assert.equal(maxActive, 2);
  });

  it('preserves per-chat review order while bounded', async () => {
    const { attachHandlers } = require('./whatsapp-bot');
    const { transport, pending } = makeInboundHarness();
    const seen = [];
    let active = 0;
    let maxActive = 0;
    attachHandlers(transport, inboundDeps({ INBOUND_MAX_CONCURRENCY: '3' }, async (messages) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      seen.push(messages.join('|'));
      try {
        await new Promise((resolve) => setTimeout(resolve, 15));
        return { messages: messages.map(() => ({ spans: [] })) };
      } finally {
        active -= 1;
      }
    }));
    const chatId = '85260009999@c.us';
    transport.emit('message', inboundMessage(chatId, 'first', 'same-1'));
    transport.emit('message', inboundMessage(chatId, 'second', 'same-2'));
    transport.emit('message', inboundMessage(chatId, 'third', 'same-3'));
    await Promise.all(pending);
    assert.deepEqual(seen, ['first', 'second', 'third']);
    assert.equal(maxActive, 1);
  });
});

describe('startup preflight', () => {
  function maskStub(overrides = {}) {
    const calls = { health: 0, mask: [] };
    return {
      calls,
      baseURL: 'http://mask.test',
      async health() {
        calls.health += 1;
        return { ok: true, pii_mask: true };
      },
      async maskMessages(messages) {
        calls.mask.push(messages);
        return { messages: messages.map(() => ({ spans: [] })) };
      },
      ...overrides,
    };
  }

  it('passes with a ready mask worker and a configured LLM URL', async () => {
    const maskClient = maskStub();
    const out = await runStartupPreflight({
      env: { LLM_REVIEW_ENABLED: 'true', LLM_REVIEW_API_URL: 'http://llm.test/v1' },
      maskClient,
    });
    assert.equal(maskClient.calls.health, 1);
    assert.deepEqual(maskClient.calls.mask, [['ok']]);
    assert.equal(out.llmUrl, 'http://llm.test/v1/chat/completions');
  });

  it('does not require an LLM URL when review is disabled', async () => {
    const out = await runStartupPreflight({
      env: { LLM_REVIEW_ENABLED: 'false' },
      maskClient: maskStub(),
    });
    assert.equal(out.llmUrl, null);
  });

  it('fails fast when the worker health does not report pii_mask', async () => {
    for (const health of [
      async () => ({ ok: true, pii_mask: false }),
      async () => ({ ok: true }),
      async () => ({ ok: false, pii_mask: true }),
    ]) {
      await assert.rejects(
        runStartupPreflight({
          env: { LLM_REVIEW_ENABLED: 'false' },
          maskClient: maskStub({ health }),
        }),
        (err) => {
          assert.equal(err.name, 'StartupPreflightError');
          assert.equal(err.code, 'mask_not_ready');
          assert.match(err.message, /pii_mask/);
          assert.match(err.message, /未準備好/);
          return true;
        },
      );
    }
  });

  it('reports an unreachable worker with a bilingual error', async () => {
    await assert.rejects(
      runStartupPreflight({
        env: { LLM_REVIEW_ENABLED: 'false' },
        maskClient: maskStub({ health: async () => { throw new Error('connect ECONNREFUSED'); } }),
      }),
      (err) => {
        assert.equal(err.code, 'mask_not_ready');
        assert.match(err.message, /python jevlike_serve\.py/);
        assert.match(err.message, /JEVLIKE_BASE_URL/);
        return true;
      },
    );
  });

  it('fails fast on mask API key mismatch during the smoke check', async () => {
    const denied = Object.assign(new Error('jevlike HTTP 401: {"error":"unauthorized"}'), { status: 401 });
    await assert.rejects(
      runStartupPreflight({
        env: { LLM_REVIEW_ENABLED: 'false' },
        maskClient: maskStub({ maskMessages: async () => { throw denied; } }),
      }),
      (err) => {
        assert.equal(err.name, 'StartupPreflightError');
        assert.equal(err.code, 'mask_auth_failed');
        assert.match(err.message, /401/);
        assert.match(err.message, /JEVLIKE_API_KEY/);
        return true;
      },
    );
  });

  it('reports other smoke check failures and malformed mask replies', async () => {
    for (const maskMessages of [
      async () => { throw new Error('mask down'); },
      async () => ({ ok: true }),
    ]) {
      await assert.rejects(
        runStartupPreflight({
          env: { LLM_REVIEW_ENABLED: 'false' },
          maskClient: maskStub({ maskMessages }),
        }),
        (err) => err.code === 'mask_smoke_failed' && /JEVLIKE_BASE_URL/.test(err.message),
      );
    }
  });

  it('rejects a missing health or maskMessages method', async () => {
    await assert.rejects(
      runStartupPreflight({ env: { LLM_REVIEW_ENABLED: 'false' }, maskClient: {} }),
      (err) => err.code === 'mask_health_unavailable',
    );
    await assert.rejects(
      runStartupPreflight({
        env: { LLM_REVIEW_ENABLED: 'false' },
        maskClient: maskStub({ maskMessages: undefined }),
      }),
      (err) => err.code === 'mask_unavailable',
    );
  });

  it('fails fast when LLM review is enabled with a blank or invalid URL', async () => {
    for (const env of [
      { LLM_REVIEW_ENABLED: 'true' },
      { LLM_REVIEW_ENABLED: 'true', OPENAI_BASE_URL: 'not a url' },
    ]) {
      await assert.rejects(
        runStartupPreflight({ env, maskClient: maskStub() }),
        (err) => {
          assert.equal(err.name, 'StartupPreflightError');
          assert.equal(err.code, 'llm_url_missing');
          assert.match(err.message, /LLM_REVIEW_API_URL/);
          assert.match(err.message, /OPENAI_BASE_URL/);
          assert.match(err.message, /OPENAI_API_BASE/);
          assert.match(err.message, /LLM_REVIEW_ENABLED=false/);
          return true;
        },
      );
    }
  });

  it('rejects an out-of-range confidence at preflight', async () => {
    await assert.rejects(
      runStartupPreflight({
        env: { LLM_REVIEW_ENABLED: 'false', LLM_REVIEW_MIN_CONFIDENCE: '-1' },
        maskClient: maskStub(),
      }),
      /LLM_REVIEW_MIN_CONFIDENCE/,
    );
    await assert.rejects(
      runStartupPreflight({
        env: { LLM_REVIEW_ENABLED: 'false', LLM_REVIEW_MIN_CONFIDENCE: '5' },
        maskClient: maskStub(),
      }),
      /LLM_REVIEW_MIN_CONFIDENCE/,
    );
  });

  it('rejects invalid LLM_REVIEW_MAX_TOKENS at preflight', async () => {
    for (const raw of ['-1', '12.5', 'nope']) {
      await assert.rejects(
        runStartupPreflight({
          env: { LLM_REVIEW_ENABLED: 'false', LLM_REVIEW_MAX_TOKENS: raw },
          maskClient: maskStub(),
        }),
        /LLM_REVIEW_MAX_TOKENS/,
        raw,
      );
    }
    const out = await runStartupPreflight({
      env: { LLM_REVIEW_ENABLED: 'false', LLM_REVIEW_MAX_TOKENS: 'off' },
      maskClient: maskStub(),
    });
    assert.equal(out.llmUrl, null);
  });

  it('main refuses to initialize WhatsApp when preflight fails', async () => {
    let initialized = false;
    await assert.rejects(
      main({
        env: { LLM_REVIEW_ENABLED: 'true' },
        maskClient: maskStub(),
        transport: { async initialize() { initialized = true; } },
      }),
      (err) => err.code === 'llm_url_missing',
    );
    assert.equal(initialized, false);
  });
});

describe('graceful shutdown and QR cleanup', () => {
  function makeEmitterTransport(initialWid = null) {
    const handlers = new Map();
    return {
      on(event, fn) {
        const list = handlers.get(event) || [];
        list.push(fn);
        handlers.set(event, list);
      },
      emit(event, ...args) {
        for (const fn of handlers.get(event) || []) fn(...args);
      },
      getSelfWid() {
        return initialWid;
      },
      getSessionId() {
        return 'session-1';
      },
    };
  }

  function makeSignalTarget() {
    const listeners = new Map();
    return {
      on(event, fn) {
        const list = listeners.get(event) || [];
        list.push(fn);
        listeners.set(event, list);
      },
      off(event, fn) {
        const list = listeners.get(event) || [];
        listeners.set(event, list.filter((item) => item !== fn));
      },
      once(event, fn) {
        const wrapped = (...args) => {
          this.off(event, wrapped);
          fn(...args);
        };
        this.on(event, wrapped);
      },
      emit(event, ...args) {
        for (const fn of [...(listeners.get(event) || [])]) fn(...args);
      },
      listenerCount(event) {
        return (listeners.get(event) || []).length;
      },
    };
  }

  function withTimeout(promise, ms = 1000) {
    let timer;
    return Promise.race([
      promise,
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('timed out waiting for shutdown')), ms);
      }),
    ]).finally(() => clearTimeout(timer));
  }

  it('attachHandlers stop clears timers, stops heartbeat, removes QR, and is idempotent', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-cleanup-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const outPath = path.join(dir, 'qr.html');
    const origSetInterval = global.setInterval;
    const origClearInterval = global.clearInterval;
    const createdIntervals = [];
    const clearedIntervals = [];
    global.setInterval = (...args) => {
      const handle = origSetInterval(...args);
      createdIntervals.push(handle);
      return handle;
    };
    global.clearInterval = (handle) => {
      clearedIntervals.push(handle);
      return origClearInterval(handle);
    };

    try {
      const heartbeatStops = [];
      const transport = makeEmitterTransport('85211111111@c.us');
      const { stop } = attachBotHandlers(transport, {
        env: { WA_QR_OUT_PATH: outPath },
        caregiverAlert: {
          startHeartbeat: () => () => heartbeatStops.push('stopped'),
        },
      });
      assert.equal(typeof stop, 'function');

      transport.emit('qr', 'pairing-payload');
      assert.equal(fs.existsSync(outPath), true);

      stop();
      stop();

      assert.equal(createdIntervals.length >= 1, true);
      assert.equal(createdIntervals.every((handle) => clearedIntervals.includes(handle)), true);
      assert.deepEqual(heartbeatStops, ['stopped']);
      assert.equal(fs.existsSync(outPath), false);
    } finally {
      global.setInterval = origSetInterval;
      global.clearInterval = origClearInterval;
    }
  });

  it('shutdown stops cleanup and watcher, removes QR, destroys transport, and deduplicates signals', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-shutdown-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const outPath = path.join(dir, 'qr.html');
    fs.writeFileSync(outPath, 'qr');

    const calls = [];
    const exits = [];
    const shutdown = createGracefulShutdown({
      transport: {
        async destroy() {
          calls.push('destroy');
        },
      },
      cleanup: {
        stop() {
          calls.push('cleanup');
        },
      },
      stopWatcher() {
        calls.push('watcher');
      },
      env: { WA_QR_OUT_PATH: outPath },
      timeoutMs: 100,
      onExit: (code) => exits.push(code),
    });

    const first = shutdown('SIGTERM');
    const duplicate = shutdown('SIGINT');
    assert.equal(first, duplicate);
    const code = await withTimeout(first);
    assert.equal(code, 0);
    assert.deepEqual(calls, ['cleanup', 'watcher', 'destroy']);
    assert.deepEqual(exits, [0]);
    assert.equal(fs.existsSync(outPath), false);

    const again = await shutdown('SIGTERM');
    assert.equal(again, 0);
    assert.deepEqual(calls, ['cleanup', 'watcher', 'destroy']);
    assert.deepEqual(exits, [0]);
  });

  it('shutdown isolates a failing cleanup step and still removes QR without cleanup', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-shutdown-fail-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const outPath = path.join(dir, 'qr.html');
    fs.writeFileSync(outPath, 'qr');

    const calls = [];
    const exits = [];
    const shutdown = createGracefulShutdown({
      transport: {
        async destroy() {
          calls.push('destroy');
        },
      },
      cleanup: {
        stop() {
          calls.push('cleanup');
          throw new Error('cleanup boom');
        },
      },
      stopWatcher() {
        calls.push('watcher');
        throw new Error('watcher boom');
      },
      env: { WA_QR_OUT_PATH: outPath },
      timeoutMs: 100,
      onExit: (code) => exits.push(code),
    });

    assert.equal(await withTimeout(shutdown('SIGTERM')), 0);
    assert.deepEqual(calls, ['cleanup', 'watcher', 'destroy']);
    assert.deepEqual(exits, [0]);
    assert.equal(fs.existsSync(outPath), false);
  });

  it('shutdown bounds a never-resolving destroy and reports failure', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-shutdown-timeout-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const outPath = path.join(dir, 'qr.html');
    fs.writeFileSync(outPath, 'qr');

    const exits = [];
    const started = Date.now();
    const shutdown = createGracefulShutdown({
      transport: {
        destroy: () => new Promise(() => {}),
      },
      env: { WA_QR_OUT_PATH: outPath },
      timeoutMs: 20,
      onExit: (code) => exits.push(code),
    });

    const code = await withTimeout(shutdown('SIGTERM'), 1000);
    assert.equal(code, 1);
    assert.deepEqual(exits, [1]);
    assert.equal(fs.existsSync(outPath), false);
    assert.equal(Date.now() - started < 1000, true);
  });

  it('shutdown reports a rejecting destroy as failure', async () => {
    const exits = [];
    const shutdown = createGracefulShutdown({
      transport: {
        destroy: async () => {
          throw new Error('destroy boom');
        },
      },
      env: {},
      timeoutMs: 100,
      onExit: (code) => exits.push(code),
    });
    assert.equal(await withTimeout(shutdown('SIGTERM')), 1);
    assert.deepEqual(exits, [1]);
  });

  it('main cleans up watcher, timers, listeners, and QR when initialize rejects', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-main-init-fail-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const outPath = path.join(dir, 'qr.html');
    fs.writeFileSync(outPath, 'qr');
    const water = require('./lib/malicious-hosts');
    t.after(() => water.stopMaliciousHostsWatcher());

    const signalTarget = makeSignalTarget();
    const watcherStops = [];
    const transport = makeEmitterTransport(null);
    transport.initialize = async () => {
      throw new Error('initialize failed');
    };

    await assert.rejects(
      main({
        env: {
          LLM_REVIEW_ENABLED: 'false',
          WA_QR_OUT_PATH: outPath,
          RECENT_CONTEXT_PATH: path.join(dir, 'recent-context.json'),
          LLM_REVIEW_COOLDOWN_PATH: path.join(dir, 'cooldown.json'),
          BOT_CONTACT_NAMES_PATH: path.join(dir, 'names.json'),
          USER_RESTORED_CHATS_PATH: path.join(dir, 'restored.json'),
          OPERATOR_MODE_PATH: path.join(dir, 'operator.json'),
          REVIEW_QUEUE_PATH: path.join(dir, 'queue.json'),
        },
        maskClient: {
          baseURL: 'http://mask.test',
          async health() { return { ok: true, pii_mask: true }; },
          async maskMessages() { return { messages: [{ spans: [] }] }; },
        },
        transport,
        signalTarget,
        stopWatcher: () => watcherStops.push('stopped'),
      }),
      /initialize failed/,
    );

    assert.deepEqual(watcherStops, ['stopped']);
    assert.equal(signalTarget.listenerCount('SIGTERM'), 0);
    assert.equal(signalTarget.listenerCount('SIGINT'), 0);
    assert.equal(fs.existsSync(outPath), false);
  });

  it('main handles an injected SIGTERM through signalTarget cleanly', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-main-sigterm-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const outPath = path.join(dir, 'qr.html');
    fs.writeFileSync(outPath, 'qr');
    const water = require('./lib/malicious-hosts');
    t.after(() => water.stopMaliciousHostsWatcher());

    const signalTarget = makeSignalTarget();
    const watcherStops = [];
    const destroys = [];
    let exitCode;
    let resolveExit;
    const exited = new Promise((resolve) => { resolveExit = resolve; });

    const transport = makeEmitterTransport(null);
    transport.initialize = async () => {};
    transport.destroy = async () => {
      destroys.push('destroy');
    };

    await main({
      env: {
        LLM_REVIEW_ENABLED: 'false',
        WA_QR_OUT_PATH: outPath,
        RECENT_CONTEXT_PATH: path.join(dir, 'recent-context.json'),
        LLM_REVIEW_COOLDOWN_PATH: path.join(dir, 'cooldown.json'),
        BOT_CONTACT_NAMES_PATH: path.join(dir, 'names.json'),
        USER_RESTORED_CHATS_PATH: path.join(dir, 'restored.json'),
        OPERATOR_MODE_PATH: path.join(dir, 'operator.json'),
        REVIEW_QUEUE_PATH: path.join(dir, 'queue.json'),
      },
      maskClient: {
        baseURL: 'http://mask.test',
        async health() { return { ok: true, pii_mask: true }; },
        async maskMessages() { return { messages: [{ spans: [] }] }; },
      },
      transport,
      signalTarget,
      stopWatcher: () => watcherStops.push('stopped'),
      shutdownTimeoutMs: 100,
      onExit: (code) => {
        exitCode = code;
        resolveExit(code);
      },
    });

    assert.equal(signalTarget.listenerCount('SIGTERM'), 1);
    assert.equal(signalTarget.listenerCount('SIGINT'), 1);

    signalTarget.emit('SIGTERM');
    signalTarget.emit('SIGTERM');

    await withTimeout(exited);
    assert.equal(exitCode, 0);
    assert.deepEqual(watcherStops, ['stopped']);
    assert.deepEqual(destroys, ['destroy']);
    assert.equal(fs.existsSync(outPath), false);
    assert.equal(signalTarget.listenerCount('SIGTERM'), 0);
    assert.equal(signalTarget.listenerCount('SIGINT'), 0);
  });

  it('keeps its signal listener attached while a transport once-listener runs during shutdown', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-main-coordinated-signal-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const outPath = path.join(dir, 'qr.html');
    fs.writeFileSync(outPath, 'qr');
    const water = require('./lib/malicious-hosts');
    t.after(() => water.stopMaliciousHostsWatcher());

    const signalTarget = makeSignalTarget();
    const events = [];
    let listenersSeenByTransport = 0;
    let standaloneExit = false;
    let resolveExit;
    const exited = new Promise((resolve) => { resolveExit = resolve; });

    const transport = makeEmitterTransport(null);
    transport.initialize = async () => {
      signalTarget.once('SIGTERM', () => {
        listenersSeenByTransport = signalTarget.listenerCount('SIGTERM');
        if (listenersSeenByTransport === 0) standaloneExit = true;
        events.push('transport-signal');
      });
    };
    transport.destroy = async () => {
      events.push('destroy-start');
      await Promise.resolve();
      events.push('destroy-end');
    };

    await main({
      env: {
        LLM_REVIEW_ENABLED: 'false',
        WA_QR_OUT_PATH: outPath,
        RECENT_CONTEXT_PATH: path.join(dir, 'recent-context.json'),
        LLM_REVIEW_COOLDOWN_PATH: path.join(dir, 'cooldown.json'),
        BOT_CONTACT_NAMES_PATH: path.join(dir, 'names.json'),
        USER_RESTORED_CHATS_PATH: path.join(dir, 'restored.json'),
        OPERATOR_MODE_PATH: path.join(dir, 'operator.json'),
        REVIEW_QUEUE_PATH: path.join(dir, 'queue.json'),
      },
      maskClient: {
        baseURL: 'http://mask.test',
        async health() { return { ok: true, pii_mask: true }; },
        async maskMessages() { return { messages: [{ spans: [] }] }; },
      },
      transport,
      signalTarget,
      stopWatcher: () => events.push('watcher-stop'),
      shutdownTimeoutMs: 100,
      onExit: (code) => {
        events.push(`exit:${code}`);
        assert.equal(signalTarget.listenerCount('SIGTERM'), 0);
        assert.equal(signalTarget.listenerCount('SIGINT'), 0);
        resolveExit(code);
      },
    });

    signalTarget.emit('SIGTERM');

    await withTimeout(exited);
    assert.equal(listenersSeenByTransport > 0, true);
    assert.equal(standaloneExit, false);
    assert.deepEqual(events, [
      'watcher-stop',
      'transport-signal',
      'destroy-start',
      'destroy-end',
      'exit:0',
    ]);
    assert.equal(fs.existsSync(outPath), false);
  });
});
