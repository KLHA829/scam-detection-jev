'use strict';

const { HEURISTIC_CONTACT_LABELS } = require('./block-policy');
const { extractJsonObject } = require('./llm-review');
const { OPEN_MENU, URGENT_HELP, HELP_PAGES, PRACTICE, PRACTICE_PAGES } = require('./operator-help');

const SETUP_POLL_NAME = '見到可疑訊息，你想我點做？';
const REVIEW_POLL_NAME = '呢個人點處理？';
const GUIDE_UNAVAILABLE = 'AI 暫時解釋唔到';
const GUIDE_HEADING = 'AI 點睇：';
const GUIDE_HIDDEN_PLACEHOLDER = '（資料已遮住）';

const SETUP_HELP = `想求助？撳「${OPEN_MENU.label}」。搵唔到問卷，喺呢度直接打「選單」。`;
const SETUP_INTRO = [
  '你好，我係防騙助手。見到可疑訊息，我會喺呢度提醒你。',
  '唔肯定點揀？撳下面「每次問我先」。未揀之前，我只會提醒你。',
  '揀「幫我自動處理」，我可能會幫你收埋陌生人嘅對話、改名或者封鎖佢。',
  SETUP_HELP,
].join('\n');
const SETUP_RECONFIGURE_INTRO = [
  '想改做法？請喺下面再揀一次。未揀之前照舊。',
  '唔肯定就撳「每次問我先」。自動處理可能會收埋陌生人嘅對話、改名或者封鎖佢。',
  SETUP_HELP,
].join('\n');

// `aliases` keeps votes and typed replies on polls sent with earlier wording working.
const SETUP_OPTIONS = [
  { id: 'guided', label: '每次問我先', aliases: ['逐條問我'] },
  { id: 'auto', label: '幫我自動處理', aliases: ['幫我自動處理（建議）', '自動封鎖同封存'] },
];
const LEGACY_SETUP_OPTIONS = [...SETUP_OPTIONS].reverse();

const SETUP_ANSWER_HINT = '想揀點處理可疑訊息，請撳「每次問我先」或者「幫我自動處理」。搵唔到就打「設定」。\n想求助，打「選單」。';
const SETUP_INVALID_ANSWER = `我未改任何設定。\n${SETUP_ANSWER_HINT}`;
const SETUP_REMINDER = `你仲未揀點處理可疑訊息。我而家只會提醒你。\n${SETUP_ANSWER_HINT}`;

/** @param {string} who */
function reviewReminder(who) {
  return [
    '提提你：有一條可疑訊息你仲未決定點處理。',
    ...(who ? [`邊個：${who}`] : []),
    '喺下面揀一個。你未揀之前，我唔會封鎖，亦唔會收埋對話。',
  ].join('\n');
}

const SETUP_CONFIRMATIONS = {
  auto: '好，之後陌生人嘅可疑訊息我會自動處理，每次都會喺呢度話你知。通訊錄入面嘅人，我會問咗你先。想改，撳下面選單。',
  guided: '好，之後每一條可疑訊息，我都會喺呢度問咗你先。想改，撳下面選單。',
};

const REVIEW_OPTIONS = [
  { id: 'leave', label: '唔處理', aliases: ['冇問題，唔使理', '留低'] },
  { id: 'archive', label: '收埋對話（唔封鎖）', aliases: ['收埋先，唔封鎖', '只封存'] },
  { id: 'block', label: '封鎖同收埋對話', aliases: ['封鎖佢', '封鎖並封存'] },
];
const LEGACY_REVIEW_OPTIONS = [...REVIEW_OPTIONS].reverse();

const UNBLOCK_OPTIONS = [
  { id: 'keep', label: '保持封鎖' },
  { id: 'unblock', label: '解除封鎖' },
];
const LEGACY_UNBLOCK_OPTIONS = [...UNBLOCK_OPTIONS].reverse();

const MENU_POLL_NAME = '仲想做啲乜？撳一個就得';
// Menu votes are routed by label alone, so these must not repeat any other poll's option label.
const MENU_OPTIONS = [
  URGENT_HELP,
  PRACTICE,
  { id: 'mode', label: '改處理方式' },
  { id: 'blocks', label: '睇最近封鎖咗邊個' },
  { id: 'unblock', label: '幫人解除封鎖' },
  { id: 'help', label: '點用' },
];
const MENU_PAGES = {
  menu: { name: MENU_POLL_NAME, options: MENU_OPTIONS, fallback: HELP_PAGES.urgent_help.fallback },
  ...HELP_PAGES,
  ...PRACTICE_PAGES,
};
const MENU_CHOICES = [OPEN_MENU, ...Object.values(MENU_PAGES).flatMap((page) => page.options)];

const UNBLOCK_PICK_POLL_NAME = '想解除封鎖邊個？';
const UNBLOCK_PICK_CANCEL = '唔使喇';

const ARCHIVE_REASON_LINES = {
  llm_review_scam: 'AI 睇過呢條訊息，覺得似詐騙',
  context_llm: 'AI 睇過成段對話，覺得似詐騙',
};

/** What the owner reads; the short contact-name labels stay in `block-policy`. */
const HEURISTIC_REASON_LINES = {
  lookalike_domain: '條連結扮成正式機構嘅網址',
  short_link_solicit: '用短連結叫你撳入去',
  malicious_host: '條連結係已知嘅詐騙網站',
  malicious_email_host: '個電郵地址屬於已知嘅詐騙網站',
  threat_feed_host: '條連結喺釣魚網站名單入面',
};

/**
 * @param {string|null|undefined} heuristicId
 * @param {string|null|undefined} archiveReason
 * @returns {string[]}
 */
function reasonLines(heuristicId, archiveReason) {
  const lines = [];
  const heuristic = heuristicId && HEURISTIC_CONTACT_LABELS[heuristicId] && HEURISTIC_REASON_LINES[heuristicId];
  if (heuristic) lines.push(`點解：${heuristic}`);
  if (archiveReason && archiveReason !== 'obvious_scam') {
    lines.push(`點解：${ARCHIVE_REASON_LINES[archiveReason] || 'AI 覺得可疑'}`);
  }
  return lines;
}

/** @param {number|null} [maxChars] */
function guideSystemPrompt(maxChars = null) {
  return [
    'You explain one suspicious WhatsApp chat to the account owner, in Cantonese.',
    'The transcript is already desensitised. Personal data appears as typed tokens like <PHONE_1>, <NAME_1> or <PII_1>; the type is a best-effort hint, the value is hidden, and the same token means the same hidden value. Do not reconstruct names, phones, accounts, IDs, or codes.',
    'Reply with ONE JSON object and no extra keys: {"guide":"string"}',
    maxChars === null
      ? 'guide is 2 to 4 short Cantonese sentences: which line looks wrong, what the lure may be, and how the owner can check without sending a code or money.'
      : `Write one or two short Cantonese sentences on one line, at most ${maxChars} characters total. Start with the warning and give one safe way to check without sending a code or money. Paraphrase the lure; do not quote the transcript.`,
    'Do not tell them to block, archive, or ignore. Do not name a button. Do not say you are certain.',
  ].join(' ');
}

const GUIDE_SYSTEM_PROMPT = guideSystemPrompt();

function optionLabels(options) {
  return options.map((option) => option.label);
}

function matchOption(options, text) {
  // Fold full-width digits, punctuation, and ideographic space before numeric and label matching.
  const folded = String(text || '').normalize('NFKC').trim();
  if (!folded) return null;
  // A number may carry its own label ("3 留低"), but only the label of that option.
  const numbered = folded.match(/^([123])(?:[.、\s](.*))?$/);
  const candidates = numbered ? [options[Number(numbered[1]) - 1]] : options;
  const answer = numbered ? (numbered[2] || '').trim() : folded;
  if (!answer) return candidates[0]?.id || null;
  const found = candidates.find((option) => option &&
    [option.label, ...(option.aliases || [])].some((label) => {
      const known = label.normalize('NFKC');
      // "1 幫我自動處理" names option 1 without its "(建議)" note.
      return known === answer || (numbered && known.replace(/\s*\([^)]*\)$/, '') === answer);
    }),
  );
  return found ? found.id : null;
}

function parseSetupChoice(text, byName = false) {
  // New polls put ask-first at the top. Only legacy, explicitly addressed polls use numbers.
  if (byName && /^\d/.test(String(text).normalize('NFKC').trim())) return null;
  return matchOption(byName ? SETUP_OPTIONS : LEGACY_SETUP_OPTIONS, text);
}

function parseReviewChoice(text, safeFirst = false) {
  return matchOption(safeFirst ? REVIEW_OPTIONS : LEGACY_REVIEW_OPTIONS, text);
}

function parseUnblockChoice(text, safeFirst = false) {
  return matchOption(safeFirst ? UNBLOCK_OPTIONS : LEGACY_UNBLOCK_OPTIONS, text);
}

/** Menu votes carry the option label; typed numbers are not menu answers. */
function parseMenuChoice(text) {
  const folded = String(text || '').normalize('NFKC').trim();
  if (!folded) return null;
  const found = MENU_CHOICES.find((option) => option.label.normalize('NFKC') === folded);
  return found ? found.id : null;
}

/**
 * @param {Object} [options]
 * @param {import('./types').IncomingDecision} [options.decision]
 * @param {import('./types').HeuristicResult} [options.heuristic]
 * @param {string|null} [options.pushName]
 * @param {string|null} [options.digits]
 */
function localFacts({
  decision,
  heuristic,
  pushName,
  digits,
} = {}) {
  const who = [pushName, digits].filter(Boolean).join(' · ').replace(/\s+/g, ' ').trim();
  const heuristicId =
    (heuristic && heuristic.hit && heuristic.id) ||
    (decision && decision.heuristicId) ||
    null;
  const [reason = '點解：呢條訊息有可疑之處'] = reasonLines(heuristicId, decision && decision.archiveReason);
  return `邊個：${who || '未知'}\n${reason}`;
}

function hideGuidePlaceholders(text) {
  return text.replace(/<(?:[A-Z]+_\d+|PII)>/gi, GUIDE_HIDDEN_PLACEHOLDER);
}

function usableGuide(text) {
  if (typeof text !== 'string') return null;
  const guide = text.trim();
  if (!guide || guide.length > 600) return null;
  if (/@/.test(guide) || /\d{8,}/.test(guide)) return null;
  return hideGuidePlaceholders(guide);
}

function parseGuide(payload) {
  const parsed = extractJsonObject(payload);
  const guide = usableGuide(parsed && parsed.guide);
  if (!guide) return { ok: false, guide: null };
  return { ok: true, guide };
}

/**
 * @param {Object} [options]
 * @param {string} [options.facts]
 * @param {string|null} [options.guide]
 */
function buildReviewCard({ facts, guide } = {}) {
  return `${facts || ''}\n${GUIDE_HEADING}${guide || '暫時解釋唔到'}`.trim();
}

module.exports = {
  SETUP_POLL_NAME,
  REVIEW_POLL_NAME,
  SETUP_INTRO,
  SETUP_RECONFIGURE_INTRO,
  SETUP_OPTIONS,
  SETUP_INVALID_ANSWER,
  SETUP_REMINDER,
  reviewReminder,
  SETUP_CONFIRMATIONS,
  REVIEW_OPTIONS,
  UNBLOCK_OPTIONS,
  MENU_POLL_NAME,
  MENU_OPTIONS,
  MENU_PAGES,
  UNBLOCK_PICK_POLL_NAME,
  UNBLOCK_PICK_CANCEL,
  GUIDE_UNAVAILABLE,
  GUIDE_HEADING,
  GUIDE_SYSTEM_PROMPT,
  guideSystemPrompt,
  ARCHIVE_REASON_LINES,
  reasonLines,
  optionLabels,
  parseSetupChoice,
  parseReviewChoice,
  parseUnblockChoice,
  parseMenuChoice,
  localFacts,
  GUIDE_HIDDEN_PLACEHOLDER,
  hideGuidePlaceholders,
  usableGuide,
  parseGuide,
  buildReviewCard,
};
