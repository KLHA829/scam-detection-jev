// @ts-check
'use strict';

const { domainToUnicode } = require('node:url');
const psl = require('psl');
const {
  SCHEME_PREFIX_SRC,
  TRAIL_PUNCT,
  NON_CJK_UNICODE_TLD_SRC,
  HOST_ONLY_PREFIX_SRC,
  HOST_PREFIX_SRC,
  PORT_HOST_PREFIX_SRC,
  CJK_CHAR_SRC,
  GLUED_PUNCT_SRC,
  extractUrlCandidatesFromNormalized: extractUrlCandidatesFromNormalizedWithDeps,
} = require('./url-extract-run-index');

/** URL, bare-host, and email candidate extraction for structural link checks. */

const COMMON_TLDS = [
  'com',
  'net',
  'org',
  'info',
  'biz',
  'xyz',
  'top',
  'shop',
  'site',
  'online',
  'club',
  'vip',
  'app',
  'dev',
  'live',
  'link',
  'click',
  'icu',
  'store',
  'tech',
  'fun',
  'pro',
  'asia',
  'mobi',
  'name',
  'cloud',
  'work',
  'win',
  'bid',
  'loan',
  'today',
  'life',
  'world',
  'space',
  'website',
  'email',
  'support',
  'services',
  'help',
  'ltd',
  'group',
  'one',
  'cyou',
  'buzz',
  'rest',
  'bond',
  'sbs',
  'cfd',
  'lol',
  'monster',
  'quest',
];

const COMMON_TLD_SET = new Set(COMMON_TLDS);

const URL_STOP = String.raw`\s<>"\x60{}\u3000-\u303f\uff00-\uffef`;

// Browsers skip any run of `/` or `\` after a special scheme, so `https:/host` and
// `http:\/host` open `host` just like `https://host`.
const SCHEME_PREFIX_RE = new RegExp(`^${SCHEME_PREFIX_SRC}`, 'i');

const URL_STOP_CHAR_RE = new RegExp(`[${URL_STOP}]`);
const URL_STOP_G = new RegExp(`[${URL_STOP}]`, 'g');
const SCHEME_START_G = new RegExp(`${SCHEME_PREFIX_SRC}(?=[^${URL_STOP}])`, 'gi');

// Start after URL path/query/fragment delimiters so an enclosing URL wins.
const EMAIL_LOCAL = String.raw`\p{L}\p{M}\p{N}.!$%&'*+=^_\x60{|}~-`;

const EMAIL_LABEL = String.raw`[\p{L}\p{M}\p{N}-]+`;

// `1.https://host` is a list number and a link, not a host named `1.https`.
const NOT_SCHEME_SRC = String.raw`(?!https?:[/\\])`;

const EMAIL_HOST = String.raw`(?:${EMAIL_LABEL}\.)+${NOT_SCHEME_SRC}(?:[a-z0-9-]{2,}(?![a-z0-9-])|${EMAIL_LABEL})`;

const BARE_ASCII_TLD_SRC = String.raw`${NOT_SCHEME_SRC}(?:xn--[a-z0-9-]{2,}|[a-z]{2,})`;

const CJK_BARE_BOUNDARY_SRC = String.raw`\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af`;

const NON_CJK_LABEL_CHAR_SRC = String.raw`(?![\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af])[\p{L}\p{N}\p{M}]`;

const NON_CJK_BARE_LABEL_SRC = String.raw`(?:${NON_CJK_LABEL_CHAR_SRC}|-)+`;

const BARE_LEFT_BOUNDARY_SRC = String.raw`(?:(?<!(?:${NON_CJK_LABEL_CHAR_SRC})|[./-])|(?<=[${CJK_BARE_BOUNDARY_SRC}]\.))`;

const HOST_URL_HEAD = String.raw`(?::\d+)?([/?#])?`;

const BARE_HOST_HEAD_G = new RegExp(
  String.raw`${BARE_LEFT_BOUNDARY_SRC}((?:${NON_CJK_BARE_LABEL_SRC}\.)+${BARE_ASCII_TLD_SRC}${HOST_URL_HEAD})` +
    String.raw`|${BARE_LEFT_BOUNDARY_SRC}((?:${NON_CJK_BARE_LABEL_SRC}\.)+${NON_CJK_UNICODE_TLD_SRC}${HOST_URL_HEAD})`,
  'giu',
);

// A hyphen belongs to the label. `not-bit.ly` is not a second host `bit.ly`.
const WWW_START_G = new RegExp(`(?:^|[^a-z0-9./-])(www\\.(?=[^${URL_STOP}]))`, 'gi');
const WWW_START_NO_CARET_G = new RegExp(`[^a-z0-9./-](www\\.(?=[^${URL_STOP}]))`, 'gi');

const EMAIL_RE = new RegExp(
  String.raw`(?<![${EMAIL_LOCAL}])(?:"(?:[^"\\\r\n]|\\.)*"|[${EMAIL_LOCAL}]+)@(${EMAIL_HOST})(?![/\p{L}\p{N}-])`,
  'giu',
);

const ASCII_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i;

const IDN_LABEL_RE = /^[\p{L}\p{N}\p{M}](?:[\p{L}\p{N}\p{M}-]*[\p{L}\p{N}\p{M}])?$/u;

const IDN_TEST_TLDS = new Set([
  'テスト',
  '測試',
  '测试',
  '테스트',
  'טעסט',
  'إختبار',
  'آزمایشی',
  'испытание',
  'परीक्षा',
]);

function isValidBareHostname(url) {
  let unicodeHost = url.hostname;
  try {
    unicodeHost = domainToUnicode(url.hostname) || url.hostname;
  } catch { /* fall back to raw hostname when IDN conversion fails */ }
  const tld = unicodeHost.split('.').filter(Boolean).pop() || '';
  if (!tld) return false;
  if (/^[a-z0-9-]+$/i.test(tld)) return true;
  if (IDN_TEST_TLDS.has(tld.toLowerCase())) return true;
  try {
    return psl.isValid(unicodeHost.toLowerCase());
  } catch {
    return false;
  }
}

const INVALID_PORT_HOST_RE = new RegExp(String.raw`^(${PORT_HOST_PREFIX_SRC}):(\d+)(.*)$`, 'iu');

const PORT_COMMA_LINK_RE = new RegExp(
  String.raw`^(${HOST_ONLY_PREFIX_SRC}):(\d+),(?=(?:https?:|www\.|${HOST_ONLY_PREFIX_SRC})(?:$|[/?#\\]))`,
  'iu',
);

const IPV6_PORT_RE = /^(\[[^\]]+]):(\d+)(.*)$/;

function isValidPort(digits) {
  if (!digits || !/^\d+$/.test(digits)) return false;
  const trimmed = digits.replace(/^0+/, '') || '0';
  return trimmed.length <= 5 && Number(trimmed) <= 65535;
}

const GLUED_UNDOTTED_CAPTION_SRC = String.raw`(?:[,;!()”’“‘—–·]|\.{2,})[^./?#\\@]*`;

const FORBIDDEN_HOST_BREAK_RE = new RegExp(
  String.raw`^(${HOST_PREFIX_SRC})(?:[|^[\]]|:(?!\d+(?:$|[/?#\\]|${GLUED_PUNCT_SRC}[${CJK_CHAR_SRC}]|${GLUED_UNDOTTED_CAPTION_SRC}$))).*$`,
  'iu',
);

const GLUED_PUNCT_CJK_RE = new RegExp(
  String.raw`^(${HOST_PREFIX_SRC})(${GLUED_PUNCT_SRC}(?:[,;!()”’“‘—–·~&.\s]*[${CJK_CHAR_SRC}]).*)$`,
  'iu',
);

const GLUED_UNDOTTED_CAPTION_RE = new RegExp(
  String.raw`^(${HOST_PREFIX_SRC})(${GLUED_UNDOTTED_CAPTION_SRC})$`,
  'iu',
);

const GLUED_DIRECT_CJK_RE = new RegExp(
  String.raw`^(${HOST_PREFIX_SRC})([${CJK_CHAR_SRC}][^./?#\\]*)$`,
  'iu',
);

const GLUED_SYMBOL_SRC = String.raw`(?![\x00-\x7f])[\p{S}\p{Extended_Pictographic}\u2022\u203b]`;

const GLUED_SYMBOL_TEST_RE = new RegExp(GLUED_SYMBOL_SRC, 'u');

const GLUED_SYMBOL_END_RE = new RegExp(
  String.raw`^(${HOST_PREFIX_SRC})(${GLUED_SYMBOL_SRC})[^.。｡@%/\\?#]*$`,
  'iu',
);

const RUN_INDEX_DEPS = {
  URL_STOP_CHAR_RE,
  URL_STOP_G,
  SCHEME_START_G,
  EMAIL_RE,
  WWW_START_G,
  WWW_START_NO_CARET_G,
  BARE_HOST_HEAD_G,
  isValidBareHostname,
  parseHttpUrl,
  isValidPort,
  continuesDomainAfterGlue,
  trimTrailingPunct,
  stripTrailInfo,
  unparsedSchemeTailOffset,
};

function continuesDomainAfterGlue(authSegment, tail) {
  if (!tail || tail.startsWith('..') || tail.includes('@')) return false;
  if (!parseHttpUrl(`https://${authSegment}`)) return false;
  return /^[,;!()”’“‘—–·~&][^\s/?#@,;!—–”’“‘.]*\.(?:[\p{L}\p{N}\p{M}-]+\.)*(?:xn--[a-z0-9-]+|[a-z]{2,}|[\p{L}\p{M}]{2,})(?::\d+)?$/iu.test(
    tail,
  );
}

function trailingPunctStart(text, end) {
  let start = end;
  while (start > 0 && TRAIL_PUNCT.has(text[start - 1])) start -= 1;
  return start;
}

function trimTrailingPunct(text) {
  return text.slice(0, trailingPunctStart(text, text.length));
}

function splitTrailingPunct(raw) {
  const input = String(raw || '');
  const opens = input.split('[').length - 1;
  let closes = input.split(']').length - 1;
  let end = trailingPunctStart(input, input.length);
  // Trailing punctuation never contains `[`, so only the `]` count changes here.
  while (input[end - 1] === ']' && (opens === 0 || closes > opens)) {
    closes -= 1;
    end = trailingPunctStart(input, end - 1);
  }
  return { core: input.slice(0, end), trail: input.slice(end) };
}

function hasOuterUrlTail(authEnd, authSegment) {
  return (
    authEnd !== -1 &&
    !/[\u3400-\u9fff\uf900-\ufaff]/.test(authSegment) &&
    !/https?:$/i.test(authSegment)
  );
}

function unparsedSchemeTailOffset(raw) {
  const schemeMatch = raw.match(SCHEME_PREFIX_RE);
  if (!schemeMatch) return -1;
  const afterScheme = raw.slice(schemeMatch[0].length);
  const authEnd = afterScheme.search(/[/?#\\]/);
  if (authEnd <= 0) return -1;
  const authSegment = afterScheme.slice(0, authEnd);
  if (!hasOuterUrlTail(authEnd, authSegment)) return -1;
  return schemeMatch[0].length + authEnd;
}

function stripTrailInfo(raw) {
  const out = splitTrailingPunct(raw).core;
  const schemeMatch = out.match(SCHEME_PREFIX_RE);
  const schemeLen = schemeMatch ? schemeMatch[0].length : 0;
  const afterScheme = out.slice(schemeLen);
  const authEnd = afterScheme.search(/[/?#\\]/);
  const authority = authEnd === -1 ? afterScheme : afterScheme.slice(0, authEnd);
  const atIdx = authority.lastIndexOf('@');
  const validUserinfo =
    schemeLen > 0 &&
    atIdx >= 0 &&
    !/[\u3400-\u9fff\uf900-\ufaff]/.test(authority.slice(0, atIdx));
  const userinfoPrefix = validUserinfo
    ? out.slice(0, schemeLen + atIdx + 1)
    : out.slice(0, schemeLen);
  const hostAndRest = out.slice(userinfoPrefix.length);

  const authSegment =
    authEnd === -1
      ? hostAndRest
      : hostAndRest.slice(0, Math.max(0, authEnd - (userinfoPrefix.length - schemeLen)));
  const enclosingTail = hasOuterUrlTail(authEnd, authSegment);

  if (hostAndRest.startsWith('[')) {
    const ipv6Port = authSegment.match(IPV6_PORT_RE);
    if (ipv6Port && (!isValidPort(ipv6Port[2]) || (enclosingTail && Boolean(ipv6Port[3])))) {
      return { text: `${userinfoPrefix}${ipv6Port[1]}`, hasMalformedTail: enclosingTail };
    }
  } else {
    const commaLink = authSegment.match(PORT_COMMA_LINK_RE);
    if (commaLink && isValidPort(commaLink[2])) {
      return { text: `${userinfoPrefix}${commaLink[1]}:${commaLink[2]}`, hasMalformedTail: false };
    }
    const invalidPort = authSegment.match(INVALID_PORT_HOST_RE);
    if (invalidPort && (!isValidPort(invalidPort[2]) || (enclosingTail && Boolean(invalidPort[3])))) {
      return {
        text: trimTrailingPunct(`${userinfoPrefix}${invalidPort[1]}`),
        hasMalformedTail: enclosingTail,
      };
    }
    const forbidden = authSegment.match(FORBIDDEN_HOST_BREAK_RE);
    if (forbidden) {
      return {
        text: trimTrailingPunct(`${userinfoPrefix}${forbidden[1]}`),
        hasMalformedTail: enclosingTail,
      };
    }
  }

  const gluedCjk = authSegment.match(GLUED_PUNCT_CJK_RE);
  if (gluedCjk && !continuesDomainAfterGlue(authSegment, gluedCjk[2])) {
    return { text: trimTrailingPunct(`${userinfoPrefix}${gluedCjk[1]}`), hasMalformedTail: false };
  }

  if (authEnd === -1) {
    const caption = hostAndRest.match(GLUED_UNDOTTED_CAPTION_RE);
    if (caption) {
      return { text: trimTrailingPunct(`${userinfoPrefix}${caption[1]}`), hasMalformedTail: false };
    }
    const directCjk = hostAndRest.match(GLUED_DIRECT_CJK_RE);
    if (directCjk) {
      return { text: trimTrailingPunct(`${userinfoPrefix}${directCjk[1]}`), hasMalformedTail: false };
    }
  }
  return { text: out, hasMalformedTail: false };
}

function parseHttpUrl(text) {
  if (!text) return null;
  const withScheme = SCHEME_PREFIX_RE.test(text) ? text : `https://${text}`;
  let url;
  try {
    url = new URL(withScheme);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (!url.hostname) return null;
  return url;
}

function isKnownTld(label) {
  const lower = String(label || '').toLowerCase();
  return /^(?:xn--[a-z0-9-]{2,}|[a-z]{2})$/.test(lower) || COMMON_TLD_SET.has(lower);
}

function isSentenceCaseWord(label, left) {
  return label !== label.toLowerCase() && left === left.toLowerCase();
}

// A valid DNS name has at most 127 labels and 253 characters. Long ideographic-dot
// runs cannot produce a valid host past those limits, so capping the search keeps
// normalization linear on inputs like `a。a。a。…`.
const MAX_IDEOGRAPHIC_HOST_LABELS = 127;
const MAX_IDEOGRAPHIC_HOST_CHARS = 1024;

function findNextIdeographicDot(text, from) {
  for (let i = from; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0x3002 || code === 0xff61) return i;
  }
  return -1;
}

function normalizeHostSegments(hostCandidate, hasUrlTail) {
  if (!/[。｡]/.test(hostCandidate)) return hostCandidate;
  const segments = [];
  const segmentEnds = [];
  let pos = 0;
  let delimiters = 0;
  let totalK;
  for (;;) {
    const next = findNextIdeographicDot(hostCandidate, pos);
    if (next === -1) {
      segments.push(hostCandidate.slice(pos));
      segmentEnds.push(hostCandidate.length);
      totalK = delimiters;
      break;
    }
    segments.push(hostCandidate.slice(pos, next));
    segmentEnds.push(next);
    pos = next + 1;
    delimiters += 1;
    if (delimiters > MAX_IDEOGRAPHIC_HOST_LABELS) {
      totalK = MAX_IDEOGRAPHIC_HOST_LABELS + 1;
      break;
    }
  }
  const maxK = Math.min(totalK, MAX_IDEOGRAPHIC_HOST_LABELS);
  if (maxK < 1) return hostCandidate;

  const prefNonEmpty = new Array(maxK + 1).fill(true);
  const prefAsciiOk = new Array(maxK + 1).fill(true);
  const prefAllLower = new Array(maxK + 1).fill(true);
  const prefHasCompleteHost = new Array(maxK + 1).fill(false);
  const prefLen = new Array(maxK + 1).fill(0);
  let labelsSoFar = 0;
  for (let count = 1; count <= maxK; count += 1) {
    const seg = segments[count - 1];
    prefNonEmpty[count] = prefNonEmpty[count - 1] && Boolean(seg);
    const segAsciiOk = count < 2 || seg.split('.').every((label) => ASCII_LABEL_RE.test(label));
    prefAsciiOk[count] = prefAsciiOk[count - 1] && segAsciiOk;
    prefAllLower[count] = prefAllLower[count - 1] && seg === seg.toLowerCase();
    const segLabels = seg.split('.');
    labelsSoFar += segLabels.length;
    prefHasCompleteHost[count] =
      prefHasCompleteHost[count - 1] ||
      (labelsSoFar >= 2 && isKnownTld(segLabels[segLabels.length - 1]));
    prefLen[count] = prefLen[count - 1] + (count > 1 ? 1 : 0) + seg.length;
  }

  for (let k = maxK; k >= 1; k -= 1) {
    if (!prefNonEmpty[k] || !prefAsciiOk[k]) continue;
    const isFull = k === totalK;
    const tailFollows = isFull && hasUrlTail;
    const lastRaw = segments[k];
    if (!lastRaw) continue;
    if (prefLen[k] + 1 + lastRaw.length > MAX_IDEOGRAPHIC_HOST_CHARS) continue;

    const { core: segBase, trail: segTrail } = tailFollows
      ? { core: lastRaw, trail: '' }
      : splitTrailingPunct(lastRaw);
    if (!segBase) continue;

    let lastSeg = segBase;
    let gluedCjk = '';
    if (isFull && !hasUrlTail) {
      const cjkMatch = segBase.match(
        /^((?:(?:[a-z0-9-]+\.)*(?:xn--[a-z0-9-]+|[a-z0-9-]+))(?::\d+)?)([\u3400-\u9fff\uf900-\ufaff][^./?#]*)$/i,
      );
      if (cjkMatch) {
        lastSeg = cjkMatch[1];
        gluedCjk = cjkMatch[2];
      }
    }

    const portMatch = lastSeg.match(/^(.*):(\d+)$/);
    const lastSegHost = portMatch ? portMatch[1] : lastSeg;
    const portSuffix = portMatch ? `:${portMatch[2]}` : '';
    const hasPort = Boolean(portMatch);

    const prefixHost = segments.slice(0, k).join('.');
    const host = `${prefixHost}.${lastSegHost}`;
    const allLabels = host.split('.');
    if (allLabels.length < 2 || !allLabels.every((label) => IDN_LABEL_RE.test(label))) continue;
    if (!parseHttpUrl(`https://${host}`)) continue;

    const lastLabels = lastSegHost.split('.');
    const lastSegDotted = lastLabels.length >= 2;
    const lastSegAscii = lastLabels.every((label) => ASCII_LABEL_RE.test(label));
    const finalLabel = lastLabels[lastLabels.length - 1];
    const finalIsKnownTld = isKnownTld(finalLabel);
    const finalLooksLikeTld = /^(?:xn--[a-z0-9-]{2,}|[a-z]{2,})$/i.test(finalLabel);

    const hasEarlierCompleteHost = prefHasCompleteHost[k];
    const leftHost = prefAllLower[k] ? '' : 'X';

    let accept = false;
    if (lastSegDotted) {
      accept = tailFollows || hasPort || (finalLooksLikeTld && !isSentenceCaseWord(finalLabel, leftHost));
    } else if (lastSegAscii) {
      if (tailFollows || hasPort) {
        accept = true;
      } else if (finalIsKnownTld) {
        accept = !hasEarlierCompleteHost || !isSentenceCaseWord(finalLabel, leftHost);
      } else {
        accept = !hasEarlierCompleteHost && !isSentenceCaseWord(finalLabel, leftHost);
      }
    }

    if (accept) {
      const remainder = hostCandidate.slice(segmentEnds[k]);
      return `${host}${portSuffix}${gluedCjk}${segTrail}${remainder}`;
    }
  }
  return hostCandidate;
}

function normalizeSchemeAuthority(full, offset, source) {
  const [prefix] = /** @type {RegExpMatchArray} */ (full.match(SCHEME_PREFIX_RE));
  const schemeEnd = prefix.length;
  const rest = full.slice(schemeEnd);
  if (!/[。｡]/.test(rest)) return full;
  const nextChar = source[offset + full.length] || '';
  const hasUrlTail = nextChar === '/' || nextChar === '?' || nextChar === '#';
  const { core, trail } = hasUrlTail ? { core: rest, trail: '' } : splitTrailingPunct(rest);
  if (!/[。｡]/.test(core)) return full;
  const firstStop = core.search(/[。｡]/);
  const atIdx = core.lastIndexOf('@', firstStop);
  const userinfo = atIdx >= 0 ? core.slice(0, atIdx + 1) : '';
  const hostCandidate = atIdx >= 0 ? core.slice(atIdx + 1) : core;
  const normalized = normalizeHostSegments(hostCandidate, hasUrlTail);
  return `${prefix}${userinfo}${normalized}${trail}`;
}

const GRAPHEME_SEGMENTER = new Intl.Segmenter('en', { granularity: 'grapheme' });

function isNfkcIdentityFast(raw) {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code <= 0x7f) {
      if (code === 0x0a || code === 0x0d) return false;
    } else if (code < 0x3400 || code > 0x9fff) {
      return false;
    }
  }
  return true;
}

function nfkcWithOffsetMap(raw) {
  if (typeof raw === 'string' && isNfkcIdentityFast(raw)) {
    const len = raw.length;
    const mapStart = new Array(len);
    const mapEnd = new Array(len);
    for (let i = 0; i < len; i += 1) {
      mapStart[i] = i;
      mapEnd[i] = i + 1;
    }
    return { nfkc: raw, mapStart, mapEnd };
  }
  const chunks = [];
  for (const { segment, index } of GRAPHEME_SEGMENTER.segment(raw)) {
    const segEnd = index + segment.length;
    const segNfkc = segment.normalize('NFKC');
    const prev = chunks[chunks.length - 1];
    if (prev) {
      const combined = (prev.raw + segment).normalize('NFKC');
      if (combined !== prev.nfkc + segNfkc) {
        prev.raw += segment;
        prev.end = segEnd;
        prev.nfkc = combined;
        continue;
      }
    }
    chunks.push({ start: index, end: segEnd, raw: segment, nfkc: segNfkc });
  }
  let nfkc = '';
  const mapStart = [];
  const mapEnd = [];
  for (const chunk of chunks) {
    for (let i = 0; i < chunk.nfkc.length; i += 1) {
      mapStart.push(chunk.start);
      mapEnd.push(chunk.end);
    }
    nfkc += chunk.nfkc;
  }
  return { nfkc, mapStart, mapEnd };
}

const FORMAT_CHAR_TEST_RE = /[\u061C\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/;
const FORMAT_CHAR_RE = /[\u061C\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;

function isFormatCharCode(code) {
  return (
    code === 0x061c ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x206f) ||
    code === 0xfeff
  );
}

function looksLikeDefangedSchemeEnd(text, at) {
  const next = text[at] || '';
  return next === ':' || ((next === 's' || next === 'S') && text[at + 1] === ':');
}

function foldDefangedText(text) {
  const chars = text.split('');
  for (let i = 0; i + 3 < chars.length; i += 1) {
    if (
      chars[i].toLowerCase() === 'h' &&
      chars[i + 1].toLowerCase() === 'x' &&
      chars[i + 2].toLowerCase() === 'x' &&
      chars[i + 3].toLowerCase() === 'p' &&
      looksLikeDefangedSchemeEnd(text, i + 4)
    ) {
      chars[i] = 'h';
      chars[i + 1] = 't';
      chars[i + 2] = 't';
      chars[i + 3] = 'p';
      i += 3;
    }
  }
  const out = [];
  for (let i = 0; i < chars.length; i += 1) {
    if (chars[i] === '[' && chars[i + 1] === '.' && chars[i + 2] === ']') {
      out.push('.');
      i += 2;
      continue;
    }
    out.push(chars[i]);
  }
  return out.join('');
}

function stripFormatCharsWithOffsetMap(raw) {
  if (!FORMAT_CHAR_TEST_RE.test(raw)) {
    const len = raw.length;
    const mapStart = new Array(len);
    const mapEnd = new Array(len);
    for (let i = 0; i < len; i += 1) {
      mapStart[i] = i;
      mapEnd[i] = i + 1;
    }
    return { text: raw, mapStart, mapEnd };
  }
  const chars = [];
  const mapStart = [];
  const mapEnd = [];
  for (let i = 0; i < raw.length; i += 1) {
    if (isFormatCharCode(raw.charCodeAt(i))) continue;
    chars.push(raw[i]);
    mapStart.push(i);
    mapEnd.push(i + 1);
  }
  return { text: chars.join(''), mapStart, mapEnd };
}

function foldDefangedWithOffsetMap(text, mapStart, mapEnd) {
  if (!/hxxp|\[\.\]/i.test(text)) return { text, mapStart, mapEnd };
  const chars = text.split('');
  for (let i = 0; i + 3 < chars.length; i += 1) {
    if (
      chars[i].toLowerCase() === 'h' &&
      chars[i + 1].toLowerCase() === 'x' &&
      chars[i + 2].toLowerCase() === 'x' &&
      chars[i + 3].toLowerCase() === 'p' &&
      looksLikeDefangedSchemeEnd(text, i + 4)
    ) {
      chars[i] = 'h';
      chars[i + 1] = 't';
      chars[i + 2] = 't';
      chars[i + 3] = 'p';
      i += 3;
    }
  }
  const outChars = [];
  const nextStart = [];
  const nextEnd = [];
  for (let i = 0; i < chars.length; i += 1) {
    if (chars[i] === '[' && chars[i + 1] === '.' && chars[i + 2] === ']') {
      outChars.push('.');
      nextStart.push(mapStart[i]);
      nextEnd.push(mapEnd[i + 2]);
      i += 2;
      continue;
    }
    outChars.push(chars[i]);
    nextStart.push(mapStart[i]);
    nextEnd.push(mapEnd[i]);
  }
  return { text: outChars.join(''), mapStart: nextStart, mapEnd: nextEnd };
}

function normalizeForUrlScan(raw) {
  const input = String(raw == null ? '' : raw);
  const stripped = stripFormatCharsWithOffsetMap(input);
  const { nfkc, mapStart, mapEnd } = nfkcWithOffsetMap(stripped.text);
  const composedStart = new Array(nfkc.length);
  const composedEnd = new Array(nfkc.length);
  for (let i = 0; i < nfkc.length; i += 1) {
    const strippedStart = mapStart[i];
    const strippedEnd = mapEnd[i];
    composedStart[i] = stripped.mapStart[strippedStart] ?? strippedStart;
    composedEnd[i] = stripped.mapEnd[Math.max(0, strippedEnd - 1)] ?? strippedEnd;
  }
  const folded = foldDefangedWithOffsetMap(nfkc, composedStart, composedEnd);
  return {
    body: replaceIdeographicDots(folded.text),
    mapStart: folded.mapStart,
    mapEnd: folded.mapEnd,
  };
}

const IDEOGRAPHIC_SCHEME_RE = new RegExp(
  String.raw`${SCHEME_PREFIX_SRC}[^/\\\s?#<>"'\x60{}()[\],;!~*”’，！？、；：（）「」『』]+`,
  'gi',
);

const IDEOGRAPHIC_HOST_RE = new RegExp(
  `${SCHEME_PREFIX_SRC}[^${URL_STOP}]+|((?:^|[^a-z0-9./-])((?:[a-z0-9-]+[。｡.])*[a-z0-9-]+[。｡](?:[a-z0-9-]+[。｡.])*[a-z0-9-]+)(?![a-z0-9-]*:[/\\\\]))`,
  'gi',
);

function replaceIdeographicDotsOnce(nfkc) {
  return nfkc
    .replace(IDEOGRAPHIC_SCHEME_RE, normalizeSchemeAuthority)
    .replace(
      IDEOGRAPHIC_HOST_RE,
      (full, hostWithLead, hostRun, offset, source) => {
        if (!hostRun) return full;
        const lead = hostWithLead.slice(0, hostWithLead.length - hostRun.length);
        const nextChar = source[offset + full.length] || '';
        const hasUrlTail = nextChar === '/' || nextChar === '?' || nextChar === '#';
        return `${lead}${normalizeHostSegments(hostRun, hasUrlTail)}`;
      },
    );
}

function replaceIdeographicDots(nfkc) {
  if (nfkc.indexOf('。') === -1 && nfkc.indexOf('｡') === -1) return nfkc;
  let cur = nfkc;
  for (let i = 0; i < 8; i += 1) {
    const next = replaceIdeographicDotsOnce(cur);
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

function normalizeIdeographicHosts(text) {
  const stripped = String(text || '').replace(FORMAT_CHAR_RE, '');
  return replaceIdeographicDots(foldDefangedText(stripped.normalize('NFKC')));
}

// Index where the host of a token's last link starts, or -1 when that link may sit
// inside the path or query of an earlier one.
function lastLinkHostStart(token) {
  const slash = Math.max(token.lastIndexOf('/'), token.lastIndexOf('\\'));
  const head = token.slice(0, slash + 1);
  const link = slash >= 0 ? head.match(/https?:[/\\]+$/i) : token.match(/(?<![a-z0-9./-])www\./i);
  if (!link || link.index === undefined) return -1;
  const before = token.slice(0, link.index);
  const hostLike = before.search(/[.:]/);
  if (hostLike >= 0 && /[/\\?#]/.test(before.slice(hostLike))) return -1;
  return slash >= 0 ? slash + 1 : link.index;
}

// No top-level domain contains an emoji or symbol, so `https://host.com👈` is a link and
// message text. Blank the symbol (same length, so offsets hold) to end the host there.
// Anything later that could still be part of the address (a dot of any kind, `@`, `%` or
// a path) leaves the token alone: `https://host.com❤.ws` opens a different site.
function endHostsAtGluedSymbols(body) {
  if (!GLUED_SYMBOL_TEST_RE.test(body)) return body;
  return body.replace(/\S+/g, (token) => {
    if (!GLUED_SYMBOL_TEST_RE.test(token)) return token;
    const core = trimTrailingPunct(token);
    const hostStart = lastLinkHostStart(core);
    const glued = hostStart >= 0 && core.slice(hostStart).match(GLUED_SYMBOL_END_RE);
    if (!glued) return token;
    const at = hostStart + glued[1].length;
    return `${token.slice(0, at)}${' '.repeat(glued[2].length)}${token.slice(at + glued[2].length)}`;
  });
}

/**
 * @param {string} body
 * @param {boolean} [deduplicate]
 * @param {Array<{ start: number, end: number }>} [unparsedTails]
 */
function extractUrlCandidatesFromNormalized(body, deduplicate = true, unparsedTails) {
  return extractUrlCandidatesFromNormalizedWithDeps(
    endHostsAtGluedSymbols(body),
    RUN_INDEX_DEPS,
    deduplicate,
    unparsedTails,
  );
}

function extractUrlCandidates(text, deduplicate = true) {
  return extractUrlCandidatesFromNormalized(normalizeIdeographicHosts(text), deduplicate);
}

function extractUrls(text) {
  return extractUrlCandidates(text).map(({ url }) => url);
}

module.exports = {
  COMMON_TLDS,
  EMAIL_RE,
  SCHEME_PREFIX_SRC,
  SCHEME_PREFIX_RE,
  isValidPort,
  nfkcWithOffsetMap,
  normalizeForUrlScan,
  replaceIdeographicDots,
  normalizeIdeographicHosts,
  extractUrlCandidatesFromNormalized,
  extractUrlCandidates,
  extractUrls,
};
