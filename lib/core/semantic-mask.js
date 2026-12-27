// @ts-check
'use strict';

/**
 * V12.1 privacy-preserving semantic abstraction on already-masked text segments.
 *
 * Operates only outside existing placeholder tags (`<PHONE_1>`, `<NAME_1>`, ...)
 * and outside caller-supplied protected ranges (such as allowlisted official domains):
 * 1) Preserves currency + rough magnitude bucket for amounts (`<AMOUNT:港幣數萬元級>`).
 * 2) Preserves urgency/time-window buckets for clocks and durations (`<CLOCK>`, `<DURATION:數十分鐘>`).
 * 3) Replaces residual unmasked digit/code runs with consistent neutral `<VALUE_n>` tokens
 *    using the shared MaskTypingState, so benign order/reference numbers are never mislabeled
 *    as OTPs or accounts while still hiding raw digits.
 */

const { createMaskTypingState } = require('./pii-xxx');

const SEMANTIC_MASK_LEGEND =
  'Amounts and durations may appear as coarse buckets like <AMOUNT:...> or <DURATION:...>, clocks as <CLOCK>, and uncategorized numbers as <VALUE_1>; judge <VALUE_1> from context rather than assuming it is a verification code or account.';

// Match only real placeholder tags emitted by pii-xxx.js or semantic-mask.js so
// attacker-supplied lookalikes such as <NOTE:12345678> are never exempted.
const PLACEHOLDER_TAG_RE =
  /(<(?:(?:PHONE|ACCOUNT|NAME|URL|EMAIL|ID|CODE|PII|VALUE)_\d+|AMOUNT:(?:港幣|美元|人民幣|英鎊)?(?:數十元級|數百元級|數千元級|數萬元級|十萬元以上|未明金額)|DURATION:(?:極短|數十分鐘|約一小時|數小時至數日)|CLOCK(?::(?:點前|點鐘|點半|點))?)>)/g;
const CURRENCY_PREFIX_RE =
  /(HKD|HK\$|USD|US\$|CNY|RMB|GBP|£|\$|港幣|港元|美金|美元|人民幣|英鎊)\s*([0-9][0-9,]*(?:\.[0-9]+)?)(?:\s*(萬|千|百))?/gi;
const AMOUNT_SUFFIX_RE =
  /([0-9][0-9,]*(?:\.[0-9]+)?|[一二兩三四五六七八九十百千萬幾]+)\s*(萬蚊|千蚊|百蚊|萬港元|萬港幣|萬元|蚊|元|港元|港幣|鎊|英鎊|美金|美元|塊錢)/gu;
const CLOCK_RE = /\b\d{1,2}[:：]\d{2}\b/g;
const DURATION_RE =
  /(\d+|[一二兩三四五六七八九十]+)\s*(分鐘|秒鐘|秒|小時|個鐘|日內|天內|點前|點鐘|點半|點)/gu;
const RESIDUAL_ALNUM_DIGITS_RE =
  /(?<![A-Za-z0-9])(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9]+(?:[-._/][A-Za-z0-9]+)*(?![A-Za-z0-9])/g;
const FULLWIDTH_DIGITS_RE = /[０-９]+(?:[-./][０-９]+)*/g;

/** @type {Record<string, number>} */
const ZH_DIGIT_MAP = {
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  兩: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};

/** @type {Record<string, string>} */
const CURRENCY_MAP = {
  hkd: '港幣',
  'hk$': '港幣',
  $: '港幣',
  港幣: '港幣',
  港元: '港幣',
  usd: '美元',
  'us$': '美元',
  美金: '美元',
  美元: '美元',
  cny: '人民幣',
  rmb: '人民幣',
  人民幣: '人民幣',
  gbp: '英鎊',
  '£': '英鎊',
  英鎊: '英鎊',
};

/**
 * Parse Arabic or simple Cantonese/Chinese numerals into a numeric estimate for bucketing.
 * @param {string} str
 * @returns {number | null}
 */
function parseChineseNum(str) {
  const s = String(str || '').trim();
  if (!s) return null;
  if (/^\d[\d,]*(?:\.\d+)?$/.test(s)) return Number(s.replace(/,/g, ''));
  if (/^[一二兩三四五六七八九]?十[一二三四五六七八九]?$/.test(s)) {
    const [a, b] = s.split('十');
    return (a ? ZH_DIGIT_MAP[a] : 1) * 10 + (b ? ZH_DIGIT_MAP[b] : 0);
  }
  if (/^[一二兩三四五六七八九]百(?:[零一二三四五六七八九十]+)?$/.test(s)) {
    return ZH_DIGIT_MAP[s[0]] * 100;
  }
  if (/^[一二兩三四五六七八九]千(?:[零一二三四五六七八九百十]+)?$/.test(s)) {
    return ZH_DIGIT_MAP[s[0]] * 1000;
  }
  if (/^[一二兩三四五六七八九十]+萬(?:[一二三四五六七八九])?$/.test(s)) {
    const [a, b] = s.split('萬');
    const head = a === '十' ? 10 : (ZH_DIGIT_MAP[a] ?? parseChineseNum(a));
    return (head || 1) * 10000 + (b && ZH_DIGIT_MAP[b] ? ZH_DIGIT_MAP[b] * 1000 : 0);
  }
  if (s === '幾萬') return 30000;
  if (s === '幾千') return 3000;
  if (s === '幾百') return 300;
  if (s === '幾十') return 30;
  if (s.length === 1 && ZH_DIGIT_MAP[s] != null) return ZH_DIGIT_MAP[s];
  return null;
}

/**
 * Bucket a numeric amount into a coarse magnitude label without exposing the raw figure.
 * @param {number | null} val
 * @param {string} currency
 * @returns {string}
 */
function amountBucket(val, currency) {
  let bucket = '未明金額';
  if (val != null && Number.isFinite(val)) {
    if (val < 100) bucket = '數十元級';
    else if (val < 1000) bucket = '數百元級';
    else if (val < 10000) bucket = '數千元級';
    else if (val < 100000) bucket = '數萬元級';
    else bucket = '十萬元以上';
  }
  return currency ? `<AMOUNT:${currency}${bucket}>` : `<AMOUNT:${bucket}>`;
}

/**
 * Assign a consistent `<VALUE_n>` token inside the shared typing state.
 * @param {string} raw
 * @param {import('./pii-xxx').MaskTypingState} state
 * @returns {string}
 */
function valueTokenFor(raw, state) {
  const key = `VALUE:${raw.normalize('NFKC').trim().toLowerCase()}`;
  const existing = state.tokenByText.get(key);
  if (existing) return existing;
  const next = (state.countByType.get('VALUE') || 0) + 1;
  state.countByType.set('VALUE', next);
  const token = `<VALUE_${next}>`;
  state.tokenByText.set(key, token);
  return token;
}

/**
 * Apply regex replacement only outside `<TAG...>` placeholders.
 * @param {string} text
 * @param {RegExp} regex
 * @param {(...args: any[]) => string} replacer
 * @returns {string}
 */
function replaceOutsideTags(text, regex, replacer) {
  return text
    .split(PLACEHOLDER_TAG_RE)
    .map((part, idx) => (idx % 2 === 1 ? part : part.replace(regex, replacer)))
    .join('');
}

/**
 * Transform one unprotected text segment.
 * @param {string} segment
 * @param {import('./pii-xxx').MaskTypingState} state
 * @returns {string}
 */
function abstractSegment(segment, state) {
  let out = segment;

  out = replaceOutsideTags(out, CURRENCY_PREFIX_RE, (_m, cur, num, unit) => {
    const mult = unit === '萬' ? 10000 : unit === '千' ? 1000 : unit === '百' ? 100 : 1;
    const val = Number(String(num).replace(/,/g, '')) * mult;
    return amountBucket(val, CURRENCY_MAP[String(cur).toLowerCase()] || '');
  });

  out = replaceOutsideTags(out, AMOUNT_SUFFIX_RE, (_m, num, unit) => {
    let val = parseChineseNum(num);
    if (val != null) {
      if (unit.startsWith('萬')) val *= 10000;
      else if (unit.startsWith('千')) val *= 1000;
      else if (unit.startsWith('百')) val *= 100;
    }
    const cur = /鎊/.test(unit) ? '英鎊' : /美/.test(unit) ? '美元' : '港幣';
    return amountBucket(val, cur);
  });

  out = replaceOutsideTags(out, CLOCK_RE, () => '<CLOCK>');

  out = replaceOutsideTags(out, DURATION_RE, (_m, num, unit) => {
    const val = parseChineseNum(num);
    if (/點/.test(unit)) return `<CLOCK:${unit}>`;
    if (/秒/.test(unit)) return '<DURATION:極短>';
    if (/分鐘/.test(unit)) {
      return val != null && val <= 30 ? '<DURATION:數十分鐘>' : '<DURATION:約一小時>';
    }
    return '<DURATION:數小時至數日>';
  });

  out = replaceOutsideTags(out, RESIDUAL_ALNUM_DIGITS_RE, (match) => valueTokenFor(match, state));
  out = replaceOutsideTags(out, FULLWIDTH_DIGITS_RE, (match) => valueTokenFor(match, state));

  return out;
}

/**
 * Apply semantic magnitude/duration bucketing and neutral `<VALUE_n>` abstraction
 * to an already-masked string while keeping protected ranges verbatim.
 *
 * @param {string} maskedText
 * @param {import('./pii-xxx').MaskTypingState | null} [state]
 * @param {{ preserveRanges?: Array<{ start: number, end: number }> }} [options]
 * @returns {string}
 */
function applySemanticMask(maskedText, state = null, options = {}) {
  const src = String(maskedText == null ? '' : maskedText);
  if (!src) return src;
  const typing = state || createMaskTypingState();
  const rawRanges = Array.isArray(options.preserveRanges) ? options.preserveRanges : [];
  const ranges = rawRanges
    .filter(
      (r) =>
        r &&
        Number.isInteger(r.start) &&
        Number.isInteger(r.end) &&
        r.start >= 0 &&
        r.end > r.start &&
        r.end <= src.length,
    )
    .sort((a, b) => a.start - b.start || b.end - a.end);

  if (!ranges.length) return abstractSegment(src, typing);

  const merged = [];
  for (const r of ranges) {
    const prev = merged[merged.length - 1];
    if (prev && r.start <= prev.end) {
      if (r.end > prev.end) prev.end = r.end;
    } else {
      merged.push({ start: r.start, end: r.end });
    }
  }

  let out = '';
  let pos = 0;
  for (const r of merged) {
    if (r.start > pos) out += abstractSegment(src.slice(pos, r.start), typing);
    out += src.slice(r.start, r.end);
    pos = r.end;
  }
  if (pos < src.length) out += abstractSegment(src.slice(pos), typing);
  return out;
}

/**
 * Append the semantic-token legend to a system prompt only when semantic masking is enabled.
 * @param {string} systemPrompt
 * @param {boolean} enabled
 * @returns {string}
 */
function withSemanticMaskLegend(systemPrompt, enabled) {
  return enabled ? `${systemPrompt} ${SEMANTIC_MASK_LEGEND}` : systemPrompt;
}

module.exports = {
  SEMANTIC_MASK_LEGEND,
  amountBucket,
  applySemanticMask,
  parseChineseNum,
  replaceOutsideTags,
  withSemanticMaskLegend,
};
