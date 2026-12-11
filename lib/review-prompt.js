'use strict';

const { HEURISTIC_CONTACT_LABELS } = require('./block-policy');
const { extractJsonObject } = require('./llm-review');

const SETUP_POLL_NAME = '見到可疑訊息，你想我點做？';
const REVIEW_POLL_NAME = '你想點處理？';
const UNBLOCK_POLL_NAME = '要唔要解除封鎖？';
const GUIDE_UNAVAILABLE = '解釋暫時出唔到';

const SETUP_INTRO = [
  '你好，我會幫你留意可疑嘅 WhatsApp 訊息。',
  '請喺下面揀一個。未揀之前，我唔會封鎖任何人，最多只會將陌生人嘅可疑對話封存（收埋，唔會刪除）。',
  '「幫我自動處理」：陌生人嘅可疑訊息我會直接處理，之後話你知。通訊錄入面嘅人，我一定問咗你先。',
  '「每次問我先」：每一條可疑訊息都問咗你先。',
  '揀一次就得。揀完之後我會俾個選單你，想改或者想知多啲，撳選單就得。',
].join('\n');
const SETUP_RECONFIGURE_INTRO = '再揀一次。未揀之前，照舊用而家嘅做法。';

// `aliases` keeps votes and typed replies on polls sent with earlier wording working.
const SETUP_OPTIONS = [
  { id: 'auto', label: '幫我自動處理（建議）', aliases: ['自動封鎖同封存'] },
  { id: 'guided', label: '每次問我先', aliases: ['逐條問我'] },
];

const SETUP_ANSWER_HINT = `撳上面問卷嘅選項，或者直接打 1 揀「${SETUP_OPTIONS[0].label}」，打 2 揀「${SETUP_OPTIONS[1].label}」。`;
const SETUP_INVALID_ANSWER = `我睇唔明你揀邊個。${SETUP_ANSWER_HINT}`;
const SETUP_REMINDER = `你仲未揀點處理可疑訊息。${SETUP_ANSWER_HINT}未揀之前，我唔會封鎖任何人。`;

const SETUP_CONFIRMATIONS = {
  auto: '好，之後陌生人嘅可疑訊息我會自動處理，每次都會喺呢度話你知。通訊錄入面嘅人，我會問咗你先。想改，撳下面選單。',
  guided: '好，之後每一條可疑訊息，我都會喺呢度問咗你先。想改，撳下面選單。',
};

const REVIEW_OPTIONS = [
  { id: 'block', label: '封鎖並封存' },
  { id: 'archive', label: '只封存' },
  { id: 'leave', label: '留低' },
];

const UNBLOCK_OPTIONS = [
  { id: 'unblock', label: '解除封鎖' },
  { id: 'keep', label: '保持封鎖' },
];

const MENU_POLL_NAME = '仲想做啲乜？撳一個就得';
// Menu votes are routed by label alone, so these must not repeat any other poll's option label.
const MENU_OPTIONS = [
  { id: 'mode', label: '改處理方式' },
  { id: 'blocks', label: '睇最近封鎖咗邊個' },
  { id: 'unblock', label: '幫人解除封鎖' },
  { id: 'help', label: '點用' },
];

const UNBLOCK_PICK_POLL_NAME = '想解除封鎖邊個？';
const UNBLOCK_PICK_CANCEL = '唔使喇';

const ARCHIVE_REASON_LINES = {
  llm_review_scam: '覆核模型認為要封存',
  context_llm: '上文覆核認為要封存',
};

const GUIDE_SYSTEM_PROMPT = [
  'You explain one suspicious WhatsApp chat to the account owner, in Cantonese.',
  'The transcript is already desensitised. Personal data appears as typed tokens like <PHONE_1>, <NAME_1> or <PII_1>; the type is a best-effort hint, the value is hidden, and the same token means the same hidden value. Do not reconstruct names, phones, accounts, IDs, or codes.',
  'Reply with ONE JSON object and no extra keys: {"guide":"string"}',
  'guide is 2 to 4 short Cantonese sentences: which line looks wrong, what the lure may be, and how the owner can check without sending a code or money.',
  'Do not tell them to block, archive, or ignore. Do not name a button. Do not say you are certain.',
].join(' ');

function optionLabels(options) {
  return options.map((option) => option.label);
}

function matchOption(options, text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const numbered = raw.match(/^([123])(?:[.、\s].*)?$/);
  const token = numbered ? numbered[1] : raw;
  const index = Number(token);
  if (String(index) === token && index >= 1 && index <= options.length) {
    return options[index - 1].id;
  }
  const found = options.find(
    (option) => option.label === raw || (option.aliases || []).includes(raw),
  );
  return found ? found.id : null;
}

function parseSetupChoice(text) {
  return matchOption(SETUP_OPTIONS, text);
}

function parseReviewChoice(text) {
  return matchOption(REVIEW_OPTIONS, text);
}

function parseUnblockChoice(text) {
  return matchOption(UNBLOCK_OPTIONS, text);
}

/** Menu votes carry the option label; typed numbers are not menu answers. */
function parseMenuChoice(text) {
  const raw = String(text || '').trim();
  const found = MENU_OPTIONS.find((option) => option.label === raw);
  return found ? found.id : null;
}

/**
 * @param {Object} [options]
 * @param {import('./types').IncomingDecision} [options.decision]
 * @param {import('./types').HeuristicResult} [options.heuristic]
 * @param {boolean|null} [options.savedContact]
 * @param {string|null} [options.pushName]
 * @param {string|null} [options.digits]
 */
function localFacts({
  decision,
  heuristic,
  savedContact,
  pushName,
  digits,
} = {}) {
  const lines = [];
  const who = [pushName, digits].filter(Boolean).join(' · ');
  if (who) lines.push(who);

  const heuristicId =
    (heuristic && heuristic.hit && heuristic.id) ||
    (decision && decision.heuristicId) ||
    null;
  const heuristicLabel = heuristicId && HEURISTIC_CONTACT_LABELS[heuristicId];
  if (heuristicLabel) lines.push(`句式：${heuristicLabel}`);

  const reason = decision && decision.archiveReason;
  if (reason && reason !== 'obvious_scam') {
    lines.push(ARCHIVE_REASON_LINES[reason] || `原因：${reason}`);
  }

  if (savedContact === true) {
    lines.push('已儲存聯絡人，唔會自動封存或封鎖，等你決定');
  } else if (savedContact === null) {
    lines.push('未能確認聯絡人是否已儲存，等你決定');
  } else if (decision && decision.action === 'block') {
    lines.push('未儲存聯絡人，原本會封鎖並封存');
  } else {
    lines.push('未儲存聯絡人，原本只會封存，唔會封鎖');
  }
  return lines.join('\n');
}

function usableGuide(text) {
  if (typeof text !== 'string') return null;
  const guide = text.trim();
  if (!guide || guide.length > 600) return null;
  if (/@/.test(guide) || /\d{8,}/.test(guide)) return null;
  return guide;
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
  const explanation = guide ? `模型講解：\n${guide}` : GUIDE_UNAVAILABLE;
  return `${facts || ''}\n\n${explanation}\n\n撳下面揀。模型唔會代你決定。`.trim();
}

module.exports = {
  SETUP_POLL_NAME,
  REVIEW_POLL_NAME,
  SETUP_INTRO,
  SETUP_RECONFIGURE_INTRO,
  SETUP_OPTIONS,
  SETUP_INVALID_ANSWER,
  SETUP_REMINDER,
  SETUP_CONFIRMATIONS,
  REVIEW_OPTIONS,
  UNBLOCK_POLL_NAME,
  UNBLOCK_OPTIONS,
  MENU_POLL_NAME,
  MENU_OPTIONS,
  UNBLOCK_PICK_POLL_NAME,
  UNBLOCK_PICK_CANCEL,
  GUIDE_UNAVAILABLE,
  GUIDE_SYSTEM_PROMPT,
  ARCHIVE_REASON_LINES,
  optionLabels,
  parseSetupChoice,
  parseReviewChoice,
  parseUnblockChoice,
  parseMenuChoice,
  localFacts,
  usableGuide,
  parseGuide,
  buildReviewCard,
};
