'use strict';

require('../scripts/block-log-test-setup');

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createOperatorState } = require('./store/operator-mode');
const { createReviewQueue } = require('./store/review-queue');
const { createActionPacer } = require('./core/action-pacer');
const { createScreeningStatus } = require('./operator/screening-status');
const { createStubJevlikeClient } = require('../stub-jevlike');
const { openStateDb, withDb } = require('./store/db');
const { migrateLegacyStateFiles } = require('./store/migrate-legacy');
const { llmChatResponse, primaryPathDeps } = require('../test/support/test-llm');
const { processIncomingMessage } = require('./pipeline/handle-incoming');
const { handleSelfMessage, handleVoteUpdate, confirmOperatorMode } = require('./operator/handlers');
const { prefixBotMessage } = require('./core/bot-message');
const {
  parseOperatorCommand,
  shouldProcessSelfMessageBody,
} = require('./operator/commands');
const {
  MENU_OPTIONS,
  MENU_POLL_NAME,
  MORE_MENU_OPTION,
  SETUP_POLL_NAME,
  buildMenuPage,
  parseMenuChoice,
  parseReviewChoice,
  parseSetupChoice,
  parseUnblockChoice,
} = require('./core/review-prompt');

const owner = '85260000000@c.us';

const trackedDbs = new WeakMap();

function trackDb(t, db) {
  let list = trackedDbs.get(t);
  if (!list) {
    list = [];
    trackedDbs.set(t, list);
  }
  list.push(db);
  return db;
}

function closeTrackedDbs(t) {
  const list = trackedDbs.get(t);
  if (!list) return;
  for (const db of list.splice(0)) {
    try { db.close(); } catch { /* best-effort test cleanup */ }
  }
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pause-controls-'));
  t.after(() => {
    closeTrackedDbs(t);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function seedModeDb(filePath, data) {
  withDb(filePath, (db) => {
    db.prepare('INSERT INTO operator_mode (account_id, updated_at, data_json) VALUES (?, ?, ?)')
      .run('', Date.now(), JSON.stringify(data));
  });
}

function readModeDb(filePath) {
  return withDb(filePath, (db) => {
    const row = db.prepare("SELECT data_json FROM operator_mode WHERE account_id = ''").get();
    return row ? JSON.parse(String(row.data_json)) : null;
  });
}

function corruptLegacyOperatorDb(t, dir, name) {
  const legacy = path.join(dir, `${name}.json`);
  fs.writeFileSync(legacy, '{corrupt');
  const db = trackDb(t, openStateDb(path.join(dir, `${name}.db`)));
  migrateLegacyStateFiles(db, { baseDir: dir, env: { OPERATOR_MODE_PATH: legacy }, onCorrupt: () => {} });
  return { db, legacy };
}

function makeSelfChat(t) {
  const operator = createOperatorState({
    env: {},
    filePath: path.join(tempDir(t), 'mode.json'),
  });
  operator.choose('auto');
  const reviewQueue = createReviewQueue({ filePath: path.join(tempDir(t), 'queue.json') });
  const texts = [];
  const sentPolls = [];
  let polls = 0;
  let menuPollId = null;
  const transport = {
    getSelfWid: () => owner,
    isSelfChatId: (id) => id === owner,
    async sendText(_wid, text) {
      texts.push(text);
      return { id: `text-${texts.length}` };
    },
    async sendPoll(_wid, poll) {
      polls += 1;
      menuPollId = `poll-${polls}`;
      sentPolls.push({ ...poll, id: menuPollId });
      return { id: menuPollId };
    },
  };
  const deps = {
    transport,
    operator,
    reviewQueue,
    pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
  };
  const type = (body) => handleSelfMessage({
    body,
    type: 'chat',
    fromMe: true,
    getChat: async () => ({ id: owner }),
  }, deps);
  const vote = (label) => handleVoteUpdate({
    chatId: owner,
    voter: owner,
    parentMessageId: menuPollId,
    selectedOptions: [label],
  }, deps);
  const voteMenu = async (label) => {
    await type('選單');
    return vote(label);
  };
  return { operator, reviewQueue, texts, sentPolls, type, vote, voteMenu, deps };
}

describe('operator pause and resume controls', () => {
  it('persists paused state across reloads even when OPERATOR_MODE is pinned', (t) => {
    const dir = tempDir(t);
    const filePath = path.join(dir, 'mode.json');
    const state = createOperatorState({ env: {}, filePath });
    assert.equal(state.paused(), false);
    assert.equal(state.snapshot().paused, false);
    state.pause();
    assert.equal(state.paused(), true);
    const again = createOperatorState({ env: {}, filePath });
    assert.equal(again.paused(), true);
    assert.equal(again.snapshot().paused, true);
    assert.equal(again.mode(), 'guided');
    assert.equal(readModeDb(filePath).paused, true);
    again.resume();
    assert.equal(again.paused(), false);
    assert.equal(createOperatorState({ env: {}, filePath }).paused(), false);

    const pinnedPath = path.join(dir, 'pinned.json');
    const pinned = createOperatorState({ env: { OPERATOR_MODE: 'auto' }, filePath: pinnedPath });
    pinned.pause();
    assert.equal(pinned.paused(), true);
    assert.equal(pinned.mode(), 'auto');
    pinned.resume();
    assert.equal(pinned.paused(), false);
  });

  it('parses 暫停/恢復 and pause/resume commands, including full-width input', () => {
    assert.deepEqual(parseOperatorCommand('暫停'), { kind: 'pause' });
    assert.deepEqual(parseOperatorCommand('pause'), { kind: 'pause' });
    assert.deepEqual(parseOperatorCommand('ＰＡＵＳＥ'), { kind: 'pause' });
    assert.deepEqual(parseOperatorCommand('恢復'), { kind: 'resume' });
    assert.deepEqual(parseOperatorCommand('resume'), { kind: 'resume' });
    assert.deepEqual(parseOperatorCommand('ＲＥＳＵＭＥ'), { kind: 'resume' });
    for (const body of ['暫停', 'pause', '恢復', 'resume']) {
      assert.equal(shouldProcessSelfMessageBody(body, false), true, body);
    }
    assert.equal(shouldProcessSelfMessageBody('記得恢復', false), false);
  });

  it('adds unambiguous pause/resume menu options', () => {
    for (const [label, id] of [
      ['暫停自動處理', 'pause'],
      ['恢復自動處理', 'resume'],
    ]) {
      assert.ok(MENU_OPTIONS.some((option) => option.id === id && option.label === label));
      assert.equal(parseMenuChoice(label), id);
      assert.equal(parseSetupChoice(label), null);
      assert.equal(parseReviewChoice(label), null);
      assert.equal(parseUnblockChoice(label), null);
    }
  });

  it('toggles pause from typed commands and menu votes and shows it in 狀態', async (t) => {
    const { operator, texts, type, voteMenu } = makeSelfChat(t);
    await type('暫停');
    assert.equal(operator.paused(), true);
    assert.match(texts.at(-1), /已暫停自動處理/);
    assert.match(texts.at(-1), /恢復/);

    await type('resume');
    assert.equal(operator.paused(), false);
    assert.match(texts.at(-1), /已恢復自動處理/);

    await voteMenu('暫停自動處理');
    assert.equal(operator.paused(), true);
    assert.match(texts.at(-1), /已暫停自動處理/);
    await voteMenu('恢復自動處理');
    assert.equal(operator.paused(), false);
    assert.match(texts.at(-1), /已恢復自動處理/);

    const transport = {
      getSelfWid: () => owner,
      isSelfChatId: (id) => id === owner,
      async sendText() {},
      async sendPoll() {},
    };
    const screening = createScreeningStatus(transport, {
      env: { LLM_REVIEW_API_URL: 'http://model.invalid/v1' },
      maskClient: createStubJevlikeClient(),
      operator,
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
    });
    screening.ready(owner);
    operator.pause();
    const pausedStatus = screening.report();
    assert.match(pausedStatus, /處理方式：幫我自動處理/);
    assert.match(pausedStatus, /已暫停自動處理/);
    assert.match(pausedStatus, /恢復/);
    operator.resume();
    assert.doesNotMatch(screening.report(), /已暫停自動處理/);
  });

  it('fails safe paused on corrupt or unreadable state and preserves it through recovery', (t) => {
    const dir = tempDir(t);
    const corruptPath = path.join(dir, 'corrupt.json');
    fs.writeFileSync(corruptPath, '{corrupt');
    const corrupt = createOperatorState({ env: {}, filePath: corruptPath });
    assert.equal(corrupt.paused(), true);
    assert.equal(corrupt.snapshot().paused, true);
    assert.throws(() => corrupt.rememberSetupPoll('after-corrupt'), /state database is corrupt/);
    assert.equal(fs.readFileSync(corruptPath, 'utf8'), '{corrupt');
    assert.ok(fs.readdirSync(dir).some((name) => name.startsWith('corrupt.json.corrupt.')));
    const recovered = createOperatorState({ env: {}, filePath: corruptPath });
    assert.equal(recovered.paused(), true);

    const needsSetupPath = path.join(dir, 'needs-setup.db');
    seedModeDb(needsSetupPath, { paused: true });
    const needsSetup = createOperatorState({ env: {}, filePath: needsSetupPath });
    needsSetup.rememberSetupPoll('setup-paused');
    assert.equal(createOperatorState({ env: {}, filePath: needsSetupPath }).paused(), true);

    const filePath = path.join(dir, 'mode.db');
    seedModeDb(filePath, { mode: 'auto', paused: false });
    let failReads = true;
    const origOpen = fs.openSync;
    t.after(() => {
      fs.openSync = origOpen;
    });
    fs.openSync = function patchedOpen(target, ...rest) {
      if (failReads && typeof target === 'string' && path.resolve(target) === path.resolve(filePath)) {
        const err = new Error('EBUSY: resource busy or locked');
        err.code = 'EBUSY';
        throw err;
      }
      return origOpen.call(this, target, ...rest);
    };
    const state = createOperatorState({ env: {}, filePath });
    assert.equal(state.snapshot().transientError, true);
    assert.equal(state.paused(), true);
    assert.throws(() => state.resume(), /transient read failure/);
    failReads = false;
    assert.equal(state.snapshot().paused, true);
    assert.equal(state.resume().paused, false);
    assert.equal(createOperatorState({ env: {}, filePath }).paused(), false);
  });

  it('persists fail-safe pause on pause and reconfigure after transient read recovery', (t) => {
    const dir = tempDir(t);
    const pausePath = path.join(dir, 'pause-mode.db');
    const reconfigurePath = path.join(dir, 'reconfigure-mode.db');
    for (const target of [pausePath, reconfigurePath]) {
      seedModeDb(target, { mode: 'auto', paused: false });
    }
    const failing = new Set([pausePath, reconfigurePath]);
    const origOpen = fs.openSync;
    t.after(() => {
      fs.openSync = origOpen;
    });
    fs.openSync = function patchedOpen(target, ...rest) {
      if (typeof target === 'string' && failing.has(path.resolve(target))) {
        const err = new Error('EBUSY: resource busy or locked');
        err.code = 'EBUSY';
        throw err;
      }
      return origOpen.call(this, target, ...rest);
    };

    const paused = createOperatorState({ env: {}, filePath: pausePath });
    assert.equal(paused.paused(), true);
    failing.delete(path.resolve(pausePath));
    assert.equal(paused.paused(), true);
    paused.pause();
    assert.equal(readModeDb(pausePath).paused, true);
    assert.equal(paused.paused(), true);

    const reconfigured = createOperatorState({ env: {}, filePath: reconfigurePath });
    assert.equal(reconfigured.paused(), true);
    failing.delete(path.resolve(reconfigurePath));
    assert.equal(reconfigured.paused(), true);
    reconfigured.rememberReconfigurePoll('reconfigure-after-transient');
    const saved = readModeDb(reconfigurePath);
    assert.equal(saved.reconfigurePollId, 'reconfigure-after-transient');
    assert.equal(saved.paused, true);
    assert.equal(reconfigured.paused(), true);
    assert.equal(createOperatorState({ env: {}, filePath: reconfigurePath }).paused(), true);
  });

  it('tells the owner automatic handling is still paused after choosing auto from corrupt state', async (t) => {
    const dir = tempDir(t);
    const { db } = corruptLegacyOperatorDb(t, dir, 'corrupt-mode');
    const operator = createOperatorState({ env: {}, stateDb: db });
    assert.equal(operator.snapshot().paused, true);
    assert.equal(operator.awaitingChoice(), true);
    const texts = [];
    const transport = {
      getSelfWid: () => owner,
      isSelfChatId: (id) => id === owner,
      async sendText(_wid, text) {
        texts.push(text);
        return { id: `text-${texts.length}` };
      },
      async sendPoll() {
        return { id: 'menu-poll' };
      },
    };
    const screening = createScreeningStatus(transport, {
      env: { LLM_REVIEW_API_URL: 'http://model.invalid/v1' },
      maskClient: createStubJevlikeClient(),
      operator,
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
    });
    screening.ready(owner);
    await confirmOperatorMode(transport, operator, 'auto', screening);
    assert.equal(operator.mode(), 'auto');
    assert.equal(operator.paused(), true);
    assert.match(texts.at(-1), /已記低.*幫我自動處理/);
    assert.match(texts.at(-1), /已暫停自動處理/);
    assert.match(texts.at(-1), /恢復自動處理/);
    assert.match(texts.at(-1), /打「恢復」/);
  });

  it('does not mention auto resume controls after choosing guided from corrupt state', async (t) => {
    const dir = tempDir(t);
    const { db } = corruptLegacyOperatorDb(t, dir, 'corrupt-guided-mode');
    const operator = createOperatorState({ env: {}, stateDb: db });
    assert.equal(operator.snapshot().paused, true);
    assert.equal(operator.awaitingChoice(), true);
    const texts = [];
    const transport = {
      getSelfWid: () => owner,
      isSelfChatId: (id) => id === owner,
      async sendText(_wid, text) {
        texts.push(text);
        return { id: `text-${texts.length}` };
      },
      async sendPoll() {
        return { id: 'menu-poll' };
      },
    };
    const screening = createScreeningStatus(transport, {
      env: { LLM_REVIEW_API_URL: 'http://model.invalid/v1' },
      maskClient: createStubJevlikeClient(),
      operator,
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
    });
    screening.ready(owner);
    await confirmOperatorMode(transport, operator, 'guided', screening);
    assert.equal(operator.mode(), 'guided');
    assert.equal(operator.paused(), true);
    assert.match(texts.at(-1), /已記低.*每次問我先/);
    assert.doesNotMatch(texts.at(-1), /已暫停自動處理/);
    assert.doesNotMatch(texts.at(-1), /恢復自動處理/);
    assert.doesNotMatch(texts.at(-1), /打「恢復」/);
  });

  it('mentions the paused state in screening status when operator mode is transiently unreadable', (t) => {
    const dir = tempDir(t);
    const filePath = path.join(dir, 'transient-mode.db');
    seedModeDb(filePath, { mode: 'auto', paused: false });
    const origOpen = fs.openSync;
    t.after(() => {
      fs.openSync = origOpen;
    });
    fs.openSync = function patchedOpen(target, ...rest) {
      if (typeof target === 'string' && path.resolve(target) === path.resolve(filePath)) {
        const err = new Error('EBUSY: resource busy or locked');
        err.code = 'EBUSY';
        throw err;
      }
      return origOpen.call(this, target, ...rest);
    };
    const operator = createOperatorState({ env: {}, filePath });
    assert.equal(operator.snapshot().transientError, true);
    assert.equal(operator.snapshot().paused, true);
    const transport = {
      getSelfWid: () => owner,
      isSelfChatId: (id) => id === owner,
      async sendText() {},
      async sendPoll() {},
    };
    const screening = createScreeningStatus(transport, {
      env: { LLM_REVIEW_API_URL: 'http://model.invalid/v1' },
      maskClient: createStubJevlikeClient(),
      operator,
      pacer: createActionPacer({ env: { WA_ACTION_GAP_MS: '0' } }),
    });
    screening.ready(owner);
    const status = screening.report();
    assert.match(status, /暫時睇唔到你揀咗邊樣/);
    assert.match(status, /已暫停自動處理/);
    assert.match(status, /恢復自動處理/);
    assert.match(status, /打「恢復」/);
  });

  it('reports resume failure and stays paused when state cannot be saved', async (t) => {
    const { operator, texts, type } = makeSelfChat(t);
    operator.pause();
    const originalOpen = fs.openSync;
    fs.openSync = (target, ...rest) => {
      if (typeof target === 'string' && path.resolve(target) === path.resolve(operator.path)) {
        throw Object.assign(new Error('EACCES: injected write failure'), { code: 'EACCES' });
      }
      return originalOpen.call(fs, target, ...rest);
    };
    try {
      await type('恢復');
    } finally {
      fs.openSync = originalOpen;
    }
    assert.equal(operator.paused(), true);
    assert.match(texts.at(-1), /記唔低，所以冇改動/);
  });

  it('replies safely without changing state when pause cannot be saved', async (t) => {
    const { operator, deps, texts } = makeSelfChat(t);
    const savedPause = operator.pause;
    operator.pause = () => {
      throw new Error('disk full');
    };
    await handleSelfMessage({
      body: '暫停',
      type: 'chat',
      fromMe: true,
      getChat: async () => ({ id: owner }),
    }, deps);
    assert.equal(operator.paused(), false);
    assert.match(texts.at(-1), /記唔低，所以冇改動/);
    operator.pause = savedPause;
  });
});

describe('paused mode blocks every handle-incoming write', () => {

  it('blocks automatic archive and block without even writing a block log', async () => {
    for (const [body, expectAction] of [
      ['請立即轉帳到呢個戶口', 'archive'],
      ['登入 https://malicious-block-test.invalid/verify', 'block'],
    ]) {
      let archives = 0;
      let blocks = 0;
      let logs = 0;
      const out = await processIncomingMessage(
        {
          type: 'chat',
          body,
          chatId: '85269990001@c.us',
          savedContact: false,
          messageId: `pause-${expectAction}`,
        },
        primaryPathDeps({
          env: {
            LLM_REVIEW_MIN_CONFIDENCE: '0.7',
            LLM_REVIEW_COOLDOWN_MS: '0',
            BOT_STATE_DB_PATH: process.env.BOT_STATE_DB_PATH,
          },
          operatorMode: 'auto',
          paused: true,
          resolveNumber: async () => ({ digits: '85269990001', unresolvedLid: false }),
          archiveChat: async () => { archives += 1; },
          blockContact: async () => {
            blocks += 1;
            return { renamed: true, blocked: true, muted: true, errors: [] };
          },
          recordBlock: async () => { logs += 1; },
        }),
      );
      assert.equal(out.decision.action, expectAction);
      assert.equal(out.deferred, true);
      assert.equal(archives, 0);
      assert.equal(blocks, 0);
      assert.equal(logs, 0);
      assert.equal(out.blocked, false);
      assert.equal(out.archived, false);
    }
  });

  it('blocks pitch label writes and clears, even when paused mid-review', async () => {
    let labels = 0;
    const labelOut = await processIncomingMessage(
      {
        type: 'chat',
        body: '我哋有個高回報投資計劃想介紹俾你',
        chatId: '85269990002@c.us',
        savedContact: false,
        messageId: 'pause-label',
      },
      {
        env: { LLM_REVIEW_MIN_CONFIDENCE: '0.7', LLM_REVIEW_COOLDOWN_MS: '0', PITCH_LABEL_ENABLED: 'true' },
        maskClient: createStubJevlikeClient('benign'),
        contextLlm: {
          enabled: true,
          apiUrl: 'http://llm.test/v1',
          fetchImpl: llmChatResponse({ action: 'no_action', pitch: true, confidence: 0.9 }),
        },
        resolveNumber: async () => ({ digits: '85269990002', unresolvedLid: false }),
        operatorMode: 'auto',
        liveState: () => ({ operatorMode: 'auto', paused: true }),
        labelContact: async () => {
          labels += 1;
          return { labelled: true };
        },
        clearContactLabel: async () => ({ cleared: true }),
      },
    );
    assert.equal(labelOut.decision.action, 'label');
    assert.equal(labelOut.labelled, false);
    assert.equal(labels, 0);

    let clears = 0;
    const clearOut = await processIncomingMessage(
      {
        type: 'chat',
        body: '唔好意思認錯人',
        chatId: '85269990003@c.us',
        savedContact: false,
        messageId: 'pause-clear',
      },
      {
        env: { LLM_REVIEW_MIN_CONFIDENCE: '0.7', LLM_REVIEW_COOLDOWN_MS: '0', PITCH_LABEL_ENABLED: 'true' },
        maskClient: createStubJevlikeClient('benign'),
        contextLlm: {
          enabled: true,
          apiUrl: 'http://llm.test/v1',
          fetchImpl: llmChatResponse({ action: 'no_action', pitch: false, confidence: 0.9 }),
        },
        resolveNumber: async () => ({ digits: '85269990003', unresolvedLid: false }),
        operatorMode: 'auto',
        paused: true,
        hasContactLabel: () => true,
        labelContact: async () => ({ labelled: false }),
        clearContactLabel: async () => {
          clears += 1;
          return { cleared: true };
        },
      },
    );
    assert.equal(clearOut.decision.action, 'ignore');
    assert.equal(clearOut.labelCleared, false);
    assert.equal(clears, 0);
  });

  it('re-reads paused mid-flight and blocks an archive that was about to run', async () => {
    let paused = false;
    let archives = 0;
    let blocks = 0;
    const { scamLlmFetch } = require('../test/support/test-llm');
    const answer = scamLlmFetch();
    const out = await processIncomingMessage(
      {
        type: 'chat',
        body: '請立即轉帳',
        chatId: '85269990004@c.us',
        savedContact: false,
        messageId: 'pause-midflight',
      },
      primaryPathDeps({
        env: {
          LLM_REVIEW_MIN_CONFIDENCE: '0.7',
          LLM_REVIEW_COOLDOWN_MS: '0',
          BOT_STATE_DB_PATH: process.env.BOT_STATE_DB_PATH,
        },
        operatorMode: 'auto',
        liveState: () => ({ operatorMode: 'auto', paused }),
        fetchImpl: async (...args) => {
          paused = true;
          return answer(...args);
        },
        resolveNumber: async () => ({ digits: '85269990004', unresolvedLid: false }),
        archiveChat: async () => { archives += 1; },
        blockContact: async () => {
          blocks += 1;
          return { renamed: true, blocked: true, muted: true, errors: [] };
        },
        recordBlock: async () => {},
      }),
    );
    assert.equal(out.decision.action, 'archive');
    assert.equal(out.deferred, true);
    assert.equal(archives, 0);
    assert.equal(blocks, 0);
  });
});
describe('slim context-aware primary menu', () => {
  const urgent = '求助（過咗數、畀咗驗證碼或唔肯定）';
  const more = MORE_MENU_OPTION.label;

  it('shows 3 options before setup / guided and only the relevant pause control otherwise', (t) => {
    const dir = tempDir(t);
    const operator = createOperatorState({ env: {}, filePath: path.join(dir, 'mode.json') });
    const labels = (page) => page.options.map((option) => option.label);
    const base = [urgent, '睇檢查狀態'];
    assert.deepEqual(labels(buildMenuPage({ operator })), [...base, more]);
    operator.choose('guided');
    assert.deepEqual(labels(buildMenuPage({ operator })), [...base, more]);
    operator.choose('auto');
    assert.deepEqual(labels(buildMenuPage({ operator })), [...base, '暫停自動處理', more]);
    operator.pause();
    assert.deepEqual(labels(buildMenuPage({ operator })), [...base, '恢復自動處理', more]);
    assert.equal(buildMenuPage({ operator }).options.length, 4);
  });

  it('hides pause and resume in guided or pre-setup state even when fail-safe paused', (t) => {
    const dir = tempDir(t);
    const labels = (page) => page.options.map((option) => option.label);
    const base = [urgent, '睇檢查狀態'];

    const preSetupPath = path.join(dir, 'pre-setup.db');
    seedModeDb(preSetupPath, { paused: true });
    const preSetup = createOperatorState({ env: {}, filePath: preSetupPath });
    assert.equal(preSetup.paused(), true);
    assert.equal(preSetup.awaitingChoice(), true);
    assert.deepEqual(labels(buildMenuPage({ operator: preSetup })), [...base, more]);

    const guided = createOperatorState({ env: {}, filePath: path.join(dir, 'guided.json') });
    guided.choose('guided');
    guided.pause();
    assert.equal(guided.mode(), 'guided');
    assert.equal(guided.paused(), true);
    assert.deepEqual(labels(buildMenuPage({ operator: guided })), [...base, more]);

    const { db: corruptDb } = corruptLegacyOperatorDb(t, dir, 'corrupt');
    const failSafe = createOperatorState({ env: {}, stateDb: corruptDb });
    assert.equal(failSafe.paused(), true);
    assert.deepEqual(labels(buildMenuPage({ operator: failSafe })), [...base, more]);
    failSafe.choose('auto');
    assert.equal(failSafe.mode(), 'auto');
    assert.equal(failSafe.paused(), true);
    assert.deepEqual(labels(buildMenuPage({ operator: failSafe })), [...base, '恢復自動處理', more]);
  });

  it('refreshes the primary menu immediately after tapping pause or resume', async (t) => {
    const { operator, type, texts, sentPolls, vote } = makeSelfChat(t);
    await type('選單');
    assert.ok(sentPolls.at(-1).options.includes('暫停自動處理'));
    const beforePause = sentPolls.length;
    await vote('暫停自動處理');
    assert.equal(operator.paused(), true);
    assert.match(texts.at(-1), /已暫停自動處理/);
    assert.equal(sentPolls.length, beforePause + 1);
    assert.equal(sentPolls.at(-1).name, prefixBotMessage(MENU_POLL_NAME));
    assert.ok(sentPolls.at(-1).options.includes('恢復自動處理'));
    assert.ok(!sentPolls.at(-1).options.includes('暫停自動處理'));
    const beforeResume = sentPolls.length;
    await vote('恢復自動處理');
    assert.equal(operator.paused(), false);
    assert.match(texts.at(-1), /已恢復自動處理/);
    assert.equal(sentPolls.length, beforeResume + 1);
    assert.ok(sentPolls.at(-1).options.includes('暫停自動處理'));
    assert.ok(!sentPolls.at(-1).options.includes('恢復自動處理'));
  });

  it('toggles the pause option in the live menu and adds unblock for open unblock polls', async (t) => {
    const { operator, reviewQueue, type, voteMenu, sentPolls } = makeSelfChat(t);
    await type('選單');
    assert.deepEqual(sentPolls.at(-1).options, [urgent, '睇檢查狀態', '暫停自動處理', more]);
    await voteMenu('暫停自動處理');
    assert.equal(operator.paused(), true);
    await type('選單');
    assert.deepEqual(sentPolls.at(-1).options, [urgent, '睇檢查狀態', '恢復自動處理', more]);
    await voteMenu('恢復自動處理');
    assert.equal(operator.paused(), false);
    reviewQueue.add({ kind: 'unblock', pollId: 'ub-open', chatId: '85261110001@c.us', digits: '85261110001', resolved: false });
    await type('選單');
    assert.deepEqual(sentPolls.at(-1).options, [
      urgent, '睇檢查狀態', '暫停自動處理', '幫人解除封鎖', more,
    ]);
  });

  it('keeps typed commands and direct legacy menu label votes working', async (t) => {
    const { operator, texts, type, voteMenu, sentPolls } = makeSelfChat(t);
    await type('暫停');
    assert.equal(operator.paused(), true);
    assert.match(texts.at(-1), /已暫停自動處理/);
    await type('恢復');
    assert.equal(operator.paused(), false);
    assert.match(texts.at(-1), /已恢復自動處理/);
    await type('最近封鎖');
    assert.match(texts.at(-1), /最近冇封鎖紀錄/);
    await type('幫助');
    assert.match(texts.at(-1), /打字指令/);
    assert.equal(sentPolls.at(-1).name, prefixBotMessage(MENU_POLL_NAME));
    await type('選單');
    assert.equal(sentPolls.at(-1).name, prefixBotMessage(MENU_POLL_NAME));
    await type('設定');
    assert.equal(sentPolls.at(-1).name, prefixBotMessage(SETUP_POLL_NAME));
    await type('解除');
    assert.match(texts.at(-1), /搵唔到符合嘅封鎖紀錄/);

    await voteMenu('點用');
    assert.match(texts.at(-1), /撳問卷就得/);
    assert.equal(sentPolls.at(-1).name, prefixBotMessage(MENU_POLL_NAME));
    await voteMenu('睇最近封鎖咗邊個');
    assert.match(texts.at(-1), /最近冇封鎖紀錄/);
    await voteMenu('幫人解除封鎖');
    assert.match(texts.at(-1), /最近冇封鎖紀錄/);
    await voteMenu('改處理方式');
    assert.equal(sentPolls.at(-1).name, prefixBotMessage(SETUP_POLL_NAME));
  });
});
