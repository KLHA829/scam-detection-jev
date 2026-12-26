'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  OPERATOR_HELP_TEXT,
  formatAmbiguousUnblock,
  formatAmbiguousKeepBlocked,
} = require('./operator/commands');
const {
  URGENT_HELP,
  PRACTICE,
  OPEN_MENU,
  HELP_PAGES,
  PRACTICE_PAGES,
} = require('./core/operator-help');
const {
  SETUP_POLL_NAME,
  SETUP_OPTIONS,
  REVIEW_OPTIONS,
  UNBLOCK_OPTIONS,
  MENU_OPTIONS,
  SAFETY_ADVICE,
  UNIDENTIFIED_WARNING,
} = require('./core/review-prompt');
const { UNVERIFIED } = require('./operator/screening-status');

const OWNER_FILES = [
  'core/action-notice.js',
  'core/operator-help.js',
  'core/review-prompt.js',
  'operator/apply-review-choice.js',
  'operator/deliver-review.js',
  'operator/guided-action.js',
  'operator/inbound-recovery.js',
  'operator/commands.js',
  'operator/handlers.js',
  'operator/menu-flow.js',
  'operator/setup-flow.js',
  'operator/unblock-flow.js',
  'operator/review-flow.js',
  'operator/screening-status.js',
];

const JARGON_PATTERN = /\b(LLM|AI\s*score|JID|LID|sync|synced|archive|archived|SQLite|SSE|JSON|HTTP|API|URL|cursor|token|webhook)\b/i;

function extractCantoneseLiterals(source) {
  // Strip block comments and line comments while keeping line counts aligned.
  const withoutComments = source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/^\s*\/\/.*$/gm, (m) => ' '.repeat(m.length))
    // Strip only legacy aliases arrays (accepted historical inputs), not the whole line.
    .replace(/aliases\s*:\s*\[[^\]]*\]/g, (m) => m.replace(/[^\n]/g, ' '));
  const results = [];
  const literalRe = /'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`/g;
  let match;
  while ((match = literalRe.exec(withoutComments)) !== null) {
    const text = match[0];
    if (!/[\u4e00-\u9fff]/.test(text)) continue;
    const line = withoutComments.slice(0, match.index).split('\n').length;
    results.push({ line, text });
  }
  return results;
}

describe('owner-facing Cantonese wording invariants', () => {
  it('keeps technical jargon and stray 投票 wording out of owner-facing Cantonese strings', () => {
    for (const file of OWNER_FILES) {
      const source = fs.readFileSync(path.join(__dirname, file), 'utf8');
      for (const { line, text } of extractCantoneseLiterals(source)) {
        assert.doesNotMatch(text, JARGON_PATTERN, `${file}:${line} contains technical jargon: ${text}`);
        assert.doesNotMatch(text, /投票/, `${file}:${line} should say 問卷 instead of 投票: ${text}`);
      }
    }
  });

  it('checks labels on aliases lines, double-quoted strings, and multi-line templates', () => {
    const sample = [
      "{ id: 'leave', label: '唔好投票', aliases: ['舊投票'] },",
      'const doubleQuoted = "同步失敗 sync";',
      'const multi = `你好',
      '請查 LLM`;',
    ].join('\n');
    const hits = extractCantoneseLiterals(sample);
    assert.ok(hits.some((h) => h.line === 1 && h.text.includes('唔好投票')));
    assert.ok(!hits.some((h) => h.text.includes('舊投票')));
    assert.ok(hits.some((h) => h.line === 2 && h.text.includes('sync')));
    assert.ok(hits.some((h) => h.line === 3 && h.text.includes('LLM')));
  });

  it('locks key plain-Cantonese labels, safe defaults, and single-action prompts', () => {
    assert.equal(SETUP_POLL_NAME, '見到可疑訊息，你想我點做？');
    assert.deepEqual(
      SETUP_OPTIONS.map((o) => o.label),
      ['每次問我先', '幫我自動處理'],
    );
    assert.deepEqual(
      REVIEW_OPTIONS.map((o) => o.label),
      ['唔處理', '收埋對話（唔封鎖）', '封鎖同收埋對話'],
    );
    assert.deepEqual(
      UNBLOCK_OPTIONS.map((o) => o.label),
      ['保持封鎖', '解除封鎖'],
    );
    assert.ok(MENU_OPTIONS.some((o) => o.label === '睇檢查狀態'));
    assert.equal(OPEN_MENU.label, '開選單求助（唔改設定）');
    assert.equal(URGENT_HELP.label, '求助（過咗數、畀咗驗證碼或唔肯定）');
    assert.equal(PRACTICE.label, '防騙練習（假例子）');
    assert.match(SAFETY_ADVICE, /唔好過數/);
    assert.match(UNIDENTIFIED_WARNING, /冇改任何對話/);
    assert.equal(UNVERIFIED, '暫時未有成功檢查嘅紀錄。');
    assert.ok(HELP_PAGES.urgent_help.options.length >= 5);
    assert.match(HELP_PAGES.bank_code.name, /銀行/);
    assert.match(PRACTICE_PAGES.practice.name, /假例子/);
    assert.match(PRACTICE_PAGES.practice_known.name, /舊號碼/);
  });

  it('uses plain Cantonese and consistent 問卷 wording in help and ambiguous command replies', () => {
    assert.match(OPERATOR_HELP_TEXT, /睇檢查狀態/);
    assert.match(OPERATOR_HELP_TEXT, /唔使打字/);
    assert.doesNotMatch(OPERATOR_HELP_TEXT, JARGON_PATTERN);
    assert.doesNotMatch(OPERATOR_HELP_TEXT, /投票/);

    const candidates = [
      { contactName: '陳生', digits: '85261110001' },
      { contactName: '李太', digits: '85262220002' },
    ];
    const ambiguousUnblock = formatAmbiguousUnblock(candidates);
    assert.match(ambiguousUnblock, /打「解除」再打完整電話號碼/);
    assert.doesNotMatch(ambiguousUnblock, /解除 完整電話號碼/);
    assert.doesNotMatch(ambiguousUnblock, /全號碼/);

    const ambiguousKeep = formatAmbiguousKeepBlocked(candidates);
    assert.match(ambiguousKeep, /問卷/);
    assert.doesNotMatch(ambiguousKeep, /投票/);
  });
});
