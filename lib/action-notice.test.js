'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { SAFETY_ADVICE } = require('./core/review-prompt');
const { sendActionNotice } = require('./operator/handlers');
const { createStubJevlikeClient } = require('../stub-jevlike');
const {
  PHONE_UNRESOLVED,
  ARCHIVE_RECOVERY_HELP,
  chatListName,
  buildActionNotice,
} = require('./core/action-notice');
const { applyReviewChoice } = require('./operator/apply-review-choice');
const { wrapUntrustedTranscript } = require('./pipeline/llm-review');

describe('chat list name', () => {
  it('uses the address-book name for a saved contact', () => {
    assert.equal(
      chatListName(
        { isMyContact: true, name: '阿明', pushname: '推廣號' },
        { _data: { notifyName: '推廣號' } },
      ),
      '阿明',
    );
  });

  it('uses the push name before a block renames an unsaved contact', () => {
    assert.equal(
      chatListName(
        { isMyContact: false, name: '封鎖·惡意域名', pushname: '陌生推廣' },
        { _data: { notifyName: '陌生推廣' } },
      ),
      '陌生推廣',
    );
  });
});

describe('action notice', () => {
  it('states who was blocked, the phone, and the local reason', () => {
    const text = buildActionNotice({
      action: 'block',
      blocked: true,
      listName: '阿明',
      digits: '85290000000',
      heuristicId: 'malicious_host',
      archiveReason: 'llm_review_scam',
    });
    assert.match(text, /^已封鎖並收埋對話/);
    assert.match(text, /邊個：阿明/);
    assert.match(text, /電話：85290000000/);
    assert.doesNotMatch(text, /封鎖線/);
    assert.match(text, /點解：條連結係已知嘅詐騙網站/);
    assert.match(text, /AI 睇過呢條訊息，覺得似詐騙/);
    assert.ok(text.includes(SAFETY_ADVICE));
    assert.doesNotMatch(text, /AI 點睇/);
    assert.doesNotMatch(text, /句式|覆核|模型|信心|左邊/);
    assert.equal(text.includes('如果係自動處理'), false);
    assert.equal(text.includes(ARCHIVE_RECOVERY_HELP), false);
  });

  it('says the phone was not resolved and still names the chat', () => {
    const text = buildActionNotice({
      action: 'archive',
      listName: '左邊個',
      digits: null,
      archiveReason: 'obvious_scam',
      heuristicId: 'lookalike_domain',
    });
    assert.match(text, /^已收埋對話，未封鎖/);
    assert.match(text, /邊個：左邊個/);
    assert.match(text, new RegExp(PHONE_UNRESOLVED));
    assert.ok(text.includes(ARCHIVE_RECOVERY_HELP));
    assert.match(text, /已封存.*取消封存/);
    assert.equal(text.includes('AI 點睇'), false);
    assert.equal(text.includes('如果係自動處理'), false);
  });

  it('keeps a local receipt when the model explanation is missing', () => {
    const text = buildActionNotice({
      action: 'block',
      blocked: false,
      listName: '阿明',
      digits: '85290000000',
    });
    assert.match(text, /^封鎖未完成，對話未收埋/);
    assert.match(text, /邊個：阿明/);
    assert.ok(text.includes(SAFETY_ADVICE));
  });

  it('says the archive did not happen', () => {
    const archivedOnly = buildActionNotice({
      action: 'archive',
      archived: false,
      listName: '阿明',
      digits: '85290000000',
    });
    assert.match(archivedOnly, /^收埋未完成/);
    assert.equal(archivedOnly.includes(ARCHIVE_RECOVERY_HELP), false);
    const blocked = buildActionNotice({
      action: 'block',
      blocked: true,
      archived: false,
      listName: '阿明',
      digits: '85290000000',
    });
    assert.match(blocked, /^已封鎖，收埋未完成/);
  });
});

describe('sendActionNotice', () => {
  async function deliver({ messages, action, blocked, digits, listName, maskClient, maskCache, llmOptions }) {
    const texts = [];
    const transport = {
      getSelfWid: () => 'owner@c.us',
      sendText: async (_wid, text) => texts.push(text),
    };
    const notice = await sendActionNotice(transport, {
      reviewMessages: messages, decision: { action }, blocked, formattedNumber: digits, archived: true,
    }, {
      env: {}, listName, maskClient, maskCache, llmReview: llmOptions, pacer: { exclusive: (fn) => fn() },
    });
    const explanation = await notice.explanation;
    return { text: texts[0], followUp: texts[1], guide: explanation.guide };
  }

  it('sends only the desensitised transcript to the chat API', async () => {
    const raw = '我係陳大文 電話 91234567 驗證碼過期請發俾我';
    const listName = '左邊名阿明';
    const digits = '85290001122';
    let sent = null;
    const notice = await deliver({
      messages: [raw],
      listName,
      digits,
      action: 'block',
      blocked: true,
      maskClient: createStubJevlikeClient(),
      llmOptions: {
        apiUrl: 'http://llm.test/v1',
        apiKey: 'secret',
        fetchImpl: async (_url, opts) => {
          sent = JSON.parse(opts.body);
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      guide: 'verification_code',
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      },
    });
    const user = sent.messages[1].content;
    assert.equal(user.includes(listName), false);
    assert.equal(user.includes(digits), false);
    assert.equal(user.includes('91234567'), false);
    assert.equal(user.includes('陳大文'), false);
    assert.equal(sent.messages[0].content.includes(raw), false);
    assert.match(user, /<NAME_1>/);
    assert.equal(JSON.stringify(sent).includes('secret'), false);
    assert.match(notice.text, new RegExp(listName));
    assert.match(notice.text, new RegExp(digits));
    assert.match(notice.text, /驗證碼/);
    assert.match(notice.followUp, /AI 點睇.*1122.*可能.*驗證碼/);
    assert.doesNotMatch(notice.text + notice.followUp, /<PHONE_1>|91234567|陳大文/);
    assert.equal(notice.text.includes('91234567'), false);
    assert.equal(notice.text.includes(raw), false);
  });

  it('still names the chat when masking fails', async () => {
    let called = false;
    const notice = await deliver({
      messages: ['驗證碼過期請發俾我'],
      listName: '左邊名阿明',
      digits: '85290001122',
      action: 'archive',
      maskClient: {
        async maskMessages() {
          throw new Error('mask down');
        },
      },
      llmOptions: {
        apiUrl: 'http://llm.test/v1',
        fetchImpl: async () => {
          called = true;
          throw new Error('should not call');
        },
      },
    });
    assert.equal(called, false);
    assert.equal(notice.guide, null);
    assert.match(notice.text, /已收埋對話，未封鎖/);
    assert.ok(notice.text.includes(ARCHIVE_RECOVERY_HELP));
    assert.match(notice.text, /邊個：左邊名阿明/);
    assert.match(notice.text, /電話：85290001122/);
    assert.ok(notice.text.includes(SAFETY_ADVICE));
    assert.equal(notice.followUp, undefined);
  });

  it('reuses cached masks and still health-checks the worker with an empty batch', async () => {
    const raw = '我係陳大文 電話 91234567 驗證碼過期請發俾我';
    const masked = '我係XXX 電話 XXX 驗證碼過期請發俾我';
    const batches = [];
    let sent = null;
    await deliver({
      messages: [raw],
      action: 'archive',
      maskCache: new Map([[raw, masked]]),
      maskClient: {
        async maskMessages(messages) {
          batches.push([...messages]);
          return { messages: messages.map(() => ({ spans: [] })) };
        },
      },
      llmOptions: {
        apiUrl: 'http://llm.test/v1',
        fetchImpl: async (_url, opts) => {
          sent = JSON.parse(opts.body);
          return new Response(
            JSON.stringify({
              choices: [{ message: { content: '{"guide":"verification_code"}' } }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      },
    });
    assert.deepEqual(batches, [[]]);
    assert.equal(sent.messages[1].content, wrapUntrustedTranscript(`[1] ${masked}`));
    assert.equal(sent.messages[1].content.includes('91234567'), false);
    assert.equal(sent.messages[1].content.includes('陳大文'), false);
  });
});

describe('guided confirmation', () => {
  it('adds the local identity after archive or block and does not add a model section', async () => {
    const record = {
      chatId: '85290000000@c.us',
      digits: '85290000000',
      listName: '阿明',
      savedContact: false,
      archiveReason: 'llm_review_scam',
      heuristicId: 'lookalike_domain',
    };
    const archived = await applyReviewChoice(record, 'archive', {
      getChat: async (id) => ({ id }),
      archiveChat: async () => {},
    });
    assert.match(archived.text, /^已收埋對話（冇封鎖）/);
    assert.ok(archived.text.includes(ARCHIVE_RECOVERY_HELP));
    assert.match(archived.text, /邊個：阿明/);
    assert.match(archived.text, /電話：85290000000/);
    assert.doesNotMatch(archived.text, /分數|封存線 \d/);
    assert.match(archived.text, /點解：條連結扮成正式機構嘅網址/);
    assert.equal(archived.text.includes('AI 點睇'), false);

    const left = await applyReviewChoice(
      { ...record, chatId: '1@c.us' },
      'leave',
      {},
    );
    assert.equal(left.text, '好，唔處理。我冇封鎖，亦冇收埋對話。');
    assert.equal(left.text.includes('阿明'), false);

    const legacy = await applyReviewChoice(
      { ...record, heuristicId: 'short_link_solicit' },
      'archive',
      { getChat: async (id) => ({ id }), archiveChat: async () => {} },
    );
    assert.match(legacy.text, /點解：用短連結叫你撳入去/);
  });
});
