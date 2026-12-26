// @ts-check
'use strict';

const { domainToUnicode } = require('node:url');
const psl = require('psl');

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
const SCHEME_PREFIX_SRC = String.raw`https?:[/\\]+`;

const SCHEME_PREFIX_RE = new RegExp(`^${SCHEME_PREFIX_SRC}`, 'i');

const URL_STOP_CHAR_RE = new RegExp(`[${URL_STOP}]`);
const URL_STOP_G = new RegExp(`[${URL_STOP}]`, 'g');
const SCHEME_START_G = new RegExp(`${SCHEME_PREFIX_SRC}(?=[^${URL_STOP}])`, 'gi');

// Start after URL path/query/fragment delimiters so an enclosing URL wins.
const EMAIL_LOCAL = String.raw`\p{L}\p{M}\p{N}.!$%&'*+=^_\x60{|}~-`;

const EMAIL_LABEL = String.raw`[\p{L}\p{M}\p{N}-]+`;

const EMAIL_HOST = String.raw`(?:${EMAIL_LABEL}\.)+(?:[a-z0-9-]{2,}(?![a-z0-9-])|${EMAIL_LABEL})`;

const BARE_ASCII_TLD_SRC = String.raw`(?:xn--[a-z0-9-]{2,}|[a-z]{2,})`;

const CJK_BARE_BOUNDARY_SRC = String.raw`\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af`;

const NON_CJK_LETTER_M_SRC = String.raw`(?![\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af])[\p{L}\p{M}]`;

const NON_CJK_LABEL_CHAR_SRC = String.raw`(?![\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af])[\p{L}\p{N}\p{M}]`;

const NON_CJK_BARE_LABEL_SRC = String.raw`(?:${NON_CJK_LABEL_CHAR_SRC}|-)+`;

const NON_CJK_NON_ASCII_LETTER_SRC = String.raw`(?!(?:[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]|[\x00-\x7f]))[\p{L}\p{M}]`;

const NON_CJK_UNICODE_TLD_SRC = String.raw`(?=(?:${NON_CJK_LETTER_M_SRC})*${NON_CJK_NON_ASCII_LETTER_SRC})(?:${NON_CJK_LETTER_M_SRC}){2,}`;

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
  } catch {}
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

const TRAIL_PUNCT = new Set("),.;!?，。｡！？、”’」』*_~`}'");

// The label class already admits `.`, so a single run ending in `.` matches the same
// strings as `(?:…+\.)+` without exponential backtracking on inputs like `www.www.www.…`.
const HOST_ONLY_PREFIX_SRC = String.raw`[^/?#@\s,;!():[\]|^\\”’“‘—–·~&]+\.(?:xn--[a-z0-9-]+|[a-z]{2,}|${NON_CJK_UNICODE_TLD_SRC})`;

const HOST_PREFIX_SRC = String.raw`${HOST_ONLY_PREFIX_SRC}(?::\d+)?`;

const PORT_HOST_PREFIX_SRC = String.raw`[^/?#@\s,;!():[\]|^\\”’“‘—–·~&]+\.(?:xn--[a-z0-9-]+|[a-z]{2,}|[\p{L}\p{M}]{2,})`;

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

const CJK_CHAR_SRC = String.raw`\u3400-\u9fff\uf900-\ufaff`;

const GLUED_PUNCT_SRC = String.raw`(?:[,;!()”’“‘—–·~&]|\.{2,})`;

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

const SCHEME_PREFIX_Y = new RegExp(SCHEME_PREFIX_SRC, 'iy');
const IPV6_PORT_Y = /(\[[^\]]+]):(\d+)/y;
const PORT_COMMA_LINK_Y = new RegExp(String.raw`(${HOST_ONLY_PREFIX_SRC}):(\d+),`, 'iuy');
const PORT_COMMA_LOOKAHEAD_RE = new RegExp(
  String.raw`^(?:https?:|www\.|${HOST_ONLY_PREFIX_SRC})(?:$|[/?#\\])`,
  'iu',
);
const INVALID_PORT_HOST_Y = new RegExp(String.raw`(${PORT_HOST_PREFIX_SRC}):(\d+)`, 'iuy');
const HOST_ONLY_PREFIX_Y = new RegExp(String.raw`(${HOST_ONLY_PREFIX_SRC})`, 'iuy');
const HOST_PREFIX_Y = new RegExp(String.raw`(${HOST_PREFIX_SRC})`, 'iuy');
const GLUED_PUNCT_Y = new RegExp(String.raw`(${HOST_PREFIX_SRC})(${GLUED_PUNCT_SRC})`, 'iuy');
const GLUED_DIRECT_CJK_Y = new RegExp(String.raw`(${HOST_PREFIX_SRC})([${CJK_CHAR_SRC}])`, 'iuy');
const DIGITS_Y = /(\d+)/y;

const GLUED_INITIAL_PUNCT = new Set(',;!()”’“‘—–·~&');
const GLUED_FILLER = new Set(',;!()”’“‘—–·~&.');
const CAPTION_PUNCT = new Set(',;!()”’“‘—–·');
const CONT_BREAK = new Set(',;!—–”’“‘|/?#@\\');
const FORBIDDEN_HOST_CHARS = new Set('|^[]% <>');
const FORBIDDEN_BREAK = new Set('|^[]');
const CAPTION_STOP = new Set('./?#\\@');
const WHITESPACE_RE = /\s/;

function isCjkCharCode(code) {
  return (code >= 0x3400 && code <= 0x9fff) || (code >= 0xf900 && code <= 0xfaff);
}

function execStickyAt(re, text, pos, boundary) {
  re.lastIndex = pos;
  const m = re.exec(text);
  if (!m || m.index !== pos) {
    re.lastIndex = 0;
    return null;
  }
  if (pos + m[0].length > boundary) {
    re.lastIndex = 0;
    const sub = text.slice(pos, boundary);
    const sm = re.exec(sub);
    re.lastIndex = 0;
    if (!sm || sm.index !== 0) return null;
    return { match: sm, end: pos + sm[0].length };
  }
  re.lastIndex = 0;
  return { match: m, end: pos + m[0].length };
}

function endsWithScheme(text, start, end) {
  const len = end - start;
  if (len < 5) return false;
  const tail = text.slice(Math.max(start, end - 6), end).toLowerCase();
  return tail.endsWith('http:') || tail.endsWith('https:');
}

function colonTailIsAllowed(body, colonIdx, authLimit, runIdx) {
  DIGITS_Y.lastIndex = colonIdx + 1;
  const dm = DIGITS_Y.exec(body);
  DIGITS_Y.lastIndex = 0;
  if (!dm || dm.index !== colonIdx + 1) return false;
  const digitsEnd = dm.index + dm[0].length;
  if (digitsEnd >= authLimit) return true;
  const c = body[digitsEnd];
  if (c === '/' || c === '?' || c === '#' || c === '\\') return true;
  if (c === '.') {
    let p = digitsEnd;
    while (p < authLimit && body[p] === '.') p += 1;
    if (p - digitsEnd >= 2 && p < authLimit && isCjkCharCode(body.charCodeAt(p))) return true;
  } else if (GLUED_INITIAL_PUNCT.has(c)) {
    if (digitsEnd + 1 < authLimit && isCjkCharCode(body.charCodeAt(digitsEnd + 1))) return true;
  }
  let post;
  if (c === '.') {
    let p = digitsEnd;
    while (p < authLimit && body[p] === '.') p += 1;
    if (p - digitsEnd < 2) return false;
    post = p;
  } else if (CAPTION_PUNCT.has(c)) {
    post = digitsEnd + 1;
  } else {
    return false;
  }
  return runIdx.nextCaptionStop[post - runIdx.rs] >= authLimit;
}

function commaLookaheadOk(body, pos, authLimit) {
  const sub = body.slice(pos, authLimit);
  return PORT_COMMA_LOOKAHEAD_RE.test(sub);
}

function buildRunIndex(body, rs, re) {
  const len = re - rs;
  const openPref = new Int32Array(len + 1);
  const closePref = new Int32Array(len + 1);
  const prevAt = new Int32Array(len + 1);
  prevAt[0] = -1;
  for (let i = 0; i < len; i += 1) {
    const abs = rs + i;
    const c = body[abs];
    openPref[i + 1] = openPref[i] + (c === '[' ? 1 : 0);
    closePref[i + 1] = closePref[i] + (c === ']' ? 1 : 0);
    prevAt[i + 1] = c === '@' ? abs : prevAt[i];
  }
  const nextDelim = new Int32Array(len + 1);
  const nextSlash = new Int32Array(len + 1);
  const nextCjk = new Int32Array(len + 1);
  const nextCaptionStop = new Int32Array(len + 1);
  const nextContBreak = new Int32Array(len + 1);
  const nextForbiddenHost = new Int32Array(len + 1);
  const nextNotGluedFiller = new Int32Array(len + 1);
  nextDelim[len] = re;
  nextSlash[len] = re;
  nextCjk[len] = re;
  nextCaptionStop[len] = re;
  nextContBreak[len] = re;
  nextForbiddenHost[len] = re;
  nextNotGluedFiller[len] = re;
  for (let i = len - 1; i >= 0; i -= 1) {
    const abs = rs + i;
    const c = body[abs];
    nextDelim[i] = c === '/' || c === '?' || c === '#' || c === '\\' ? abs : nextDelim[i + 1];
    nextSlash[i] = c === '/' ? abs : nextSlash[i + 1];
    nextCjk[i] = isCjkCharCode(body.charCodeAt(abs)) ? abs : nextCjk[i + 1];
    nextCaptionStop[i] = CAPTION_STOP.has(c) ? abs : nextCaptionStop[i + 1];
    nextContBreak[i] = CONT_BREAK.has(c) || WHITESPACE_RE.test(c) ? abs : nextContBreak[i + 1];
    nextForbiddenHost[i] = FORBIDDEN_HOST_CHARS.has(c) ? abs : nextForbiddenHost[i + 1];
    nextNotGluedFiller[i] =
      GLUED_FILLER.has(c) || WHITESPACE_RE.test(c) ? nextNotGluedFiller[i + 1] : abs;
  }
  let baseEnd = re;
  while (baseEnd > rs && TRAIL_PUNCT.has(body[baseEnd - 1])) baseEnd -= 1;
  let suffixStart = re;
  while (
    suffixStart > rs &&
    (TRAIL_PUNCT.has(body[suffixStart - 1]) || body[suffixStart - 1] === ']')
  ) {
    suffixStart -= 1;
  }
  const trailCloseEnds = [];
  for (let i = suffixStart; i < baseEnd; i += 1) {
    if (body[i] === ']') trailCloseEnds.push(i);
  }
  return {
    rs,
    re,
    len,
    openPref,
    closePref,
    prevAt,
    nextDelim,
    nextSlash,
    nextCjk,
    nextCaptionStop,
    nextDirectCjkStop: nextDelim,
    nextContBreak,
    nextForbiddenHost,
    nextNotGluedFiller,
    baseEnd,
    suffixStart,
    trailCloseEnds,
    coreEndFor(start) {
      const e0 = Math.max(start, baseEnd);
      if (e0 === start) return start;
      if (start >= suffixStart) {
        let end = e0;
        const opens = openPref[end - rs] - openPref[start - rs];
        let closes = closePref[end - rs] - closePref[start - rs];
        while (end > start && body[end - 1] === ']' && (opens === 0 || closes > opens)) {
          closes -= 1;
          end -= 1;
          while (end > start && TRAIL_PUNCT.has(body[end - 1])) end -= 1;
        }
        return end;
      }
      const opens = openPref[e0 - rs] - openPref[start - rs];
      const closes = closePref[e0 - rs] - closePref[start - rs];
      const k = trailCloseEnds.length;
      const removed = opens === 0 ? k : Math.min(k, Math.max(0, closes - opens));
      const kept = k - removed;
      if (kept > 0) return trailCloseEnds[kept - 1] + 1;
      return suffixStart;
    },
  };
}

function stripTrailInfoFast(body, start, runEnd, runIdx) {
  if (!runIdx) return stripTrailInfo(body.slice(start, runEnd));
  const rs = runIdx.rs;
  const coreEnd = runIdx.coreEndFor(start);
  const sm = execStickyAt(SCHEME_PREFIX_Y, body, start, coreEnd);
  const schemeLen = sm ? sm.match[0].length : 0;
  const schemeEnd = start + schemeLen;
  const delimAbs = runIdx.nextDelim[schemeEnd - rs];
  const hasDelim = delimAbs < coreEnd;
  const authLimit = hasDelim ? delimAbs : coreEnd;
  const atAbsRaw = runIdx.prevAt[authLimit - rs];
  const atAbs = atAbsRaw >= schemeEnd ? atAbsRaw : -1;
  const atIdx = atAbs >= 0 ? atAbs - schemeEnd : -1;
  const validUserinfo =
    schemeLen > 0 && atIdx >= 0 && runIdx.nextCjk[schemeEnd - rs] >= atAbs;
  const userinfoEndAbs = validUserinfo ? atAbs + 1 : schemeEnd;
  const hostStart = userinfoEndAbs;
  const enclosingTail = hasDelim
    ? runIdx.nextCjk[hostStart - rs] >= authLimit &&
      !endsWithScheme(body, hostStart, authLimit)
    : false;

  if (hostStart < coreEnd && body[hostStart] === '[') {
    const ipv6 = execStickyAt(IPV6_PORT_Y, body, hostStart, authLimit);
    if (ipv6) {
      const restBool = ipv6.end < authLimit;
      if (!isValidPort(ipv6.match[2]) || (enclosingTail && restBool)) {
        return {
          text: `${body.slice(start, hostStart)}${ipv6.match[1]}`,
          hasMalformedTail: enclosingTail,
        };
      }
    }
  } else {
    const comma = execStickyAt(PORT_COMMA_LINK_Y, body, hostStart, authLimit);
    if (comma) {
      if (isValidPort(comma.match[2]) && commaLookaheadOk(body, comma.end, authLimit)) {
        return {
          text: `${body.slice(start, hostStart)}${comma.match[1]}:${comma.match[2]}`,
          hasMalformedTail: false,
        };
      }
    }
    const invalidPort = execStickyAt(INVALID_PORT_HOST_Y, body, hostStart, authLimit);
    if (invalidPort) {
      const restBool = invalidPort.end < authLimit;
      if (!isValidPort(invalidPort.match[2]) || (enclosingTail && restBool)) {
        return {
          text: trimTrailingPunct(`${body.slice(start, hostStart)}${invalidPort.match[1]}`),
          hasMalformedTail: enclosingTail,
        };
      }
    }
    const hp = execStickyAt(HOST_PREFIX_Y, body, hostStart, authLimit);
    const hop = execStickyAt(HOST_ONLY_PREFIX_Y, body, hostStart, authLimit);
    let forbiddenHost = null;
    if (hp) {
      const hpEnd = hp.end;
      if (
        hpEnd < authLimit &&
        (FORBIDDEN_BREAK.has(body[hpEnd]) ||
          (body[hpEnd] === ':' && !colonTailIsAllowed(body, hpEnd, authLimit, runIdx)))
      ) {
        forbiddenHost = hp.match[1];
      } else if (hop && hop.match[0].length < hp.match[0].length && hop.end < authLimit) {
        const hopEnd = hop.end;
        if (
          FORBIDDEN_BREAK.has(body[hopEnd]) ||
          (body[hopEnd] === ':' && !colonTailIsAllowed(body, hopEnd, authLimit, runIdx))
        ) {
          forbiddenHost = hop.match[1];
        }
      }
    }
    if (forbiddenHost !== null) {
      return {
        text: trimTrailingPunct(`${body.slice(start, hostStart)}${forbiddenHost}`),
        hasMalformedTail: enclosingTail,
      };
    }
  }

  if (hostStart < authLimit) {
    const glued = execStickyAt(GLUED_PUNCT_Y, body, hostStart, authLimit);
    if (glued) {
      const tokenLen = glued.match[2].length;
      const tokenStart = glued.end - tokenLen;
      const cjkAbs = runIdx.nextCjk[glued.end - rs];
      if (
        cjkAbs < authLimit &&
        runIdx.nextNotGluedFiller[glued.end - rs] >= cjkAbs
      ) {
        const authSegment = body.slice(hostStart, authLimit);
        const tail = body.slice(tokenStart, authLimit);
        if (!continuesDomainAfterGlue(authSegment, tail)) {
          return {
            text: trimTrailingPunct(body.slice(start, tokenStart)),
            hasMalformedTail: false,
          };
        }
      }
    }
  }

  if (!hasDelim) {
    if (hostStart < coreEnd) {
      const hostPrefix = execStickyAt(HOST_PREFIX_Y, body, hostStart, coreEnd);
      if (hostPrefix) {
        const hpEnd = hostPrefix.end;
        if (hpEnd < coreEnd) {
          const c = body[hpEnd];
          let postStart = -1;
          if (c === '.') {
            if (hpEnd + 1 < coreEnd && body[hpEnd + 1] === '.') {
              postStart = hpEnd;
              while (postStart < coreEnd && body[postStart] === '.') postStart += 1;
            }
          } else if (CAPTION_PUNCT.has(c)) {
            postStart = hpEnd + 1;
          }
          if (postStart !== -1 && runIdx.nextCaptionStop[postStart - rs] >= coreEnd) {
            return {
              text: trimTrailingPunct(body.slice(start, hpEnd)),
              hasMalformedTail: false,
            };
          }
        }
      }
      const direct = execStickyAt(GLUED_DIRECT_CJK_Y, body, hostStart, coreEnd);
      if (direct) {
        const cjkPos = direct.end - direct.match[2].length;
        if (runIdx.nextDelim[cjkPos - rs] >= coreEnd) {
          return {
            text: trimTrailingPunct(body.slice(start, cjkPos)),
            hasMalformedTail: false,
          };
        }
      }
    }
  }

  if (coreEnd - start > 512) {
    if (
      atIdx < 0 &&
      body[hostStart] !== '[' &&
      runIdx.nextForbiddenHost[hostStart - rs] < authLimit
    ) {
      return { text: '', hasMalformedTail: false };
    }
    if (
      hasDelim &&
      authLimit - start < coreEnd - start &&
      !parseHttpUrl(body.slice(start, authLimit))
    ) {
      return { text: '', hasMalformedTail: false };
    }
  }
  return { text: body.slice(start, coreEnd), hasMalformedTail: false };
}

function unparsedSchemeTailOffsetFast(body, start, runEnd, runIdx) {
  if (!runIdx) return unparsedSchemeTailOffset(body.slice(start, runEnd));
  const sm = execStickyAt(SCHEME_PREFIX_Y, body, start, runEnd);
  if (!sm) return -1;
  const schemeEnd = start + sm.match[0].length;
  const delimAbs = runIdx.nextDelim[schemeEnd - runIdx.rs];
  if (delimAbs >= runEnd) return -1;
  const authEnd = delimAbs - schemeEnd;
  if (authEnd <= 0) return -1;
  if (runIdx.nextCjk[schemeEnd - runIdx.rs] < delimAbs) return -1;
  if (endsWithScheme(body, schemeEnd, delimAbs)) return -1;
  return delimAbs - start;
}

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

/**
 * @param {string} body
 * @param {boolean} [deduplicate]
 * @param {Array<{ start: number, end: number }>} [unparsedTails]
 */
function extractUrlCandidatesFromNormalized(body, deduplicate = true, unparsedTails) {
  const found = [];
  const seen = new Map();
  const runRecords = [];
  let nextSeq = 0;

  function add(candidate) {
    const { url, bare, email } = candidate;
    const key = url.href;
    if (deduplicate && seen.has(key)) {
      const index = seen.get(key);
      const previous = found[index];
      if ((previous.email && !email) || (previous.email === email && previous.bare && !bare)) {
        found[index] = candidate;
      }
      return;
    }
    seen.set(key, found.length);
    found.push(candidate);
  }

  function getRunInfo(pos) {
    let lo = 0;
    let hi = runRecords.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (runRecords[mid].start <= pos) lo = mid + 1;
      else hi = mid;
    }
    const previous = runRecords[lo - 1];
    if (previous && pos >= previous.start && pos < previous.end) return previous;
    if (pos >= body.length || URL_STOP_CHAR_RE.test(body[pos])) {
      return { start: pos, end: pos, idx: null };
    }
    let runStart = pos;
    while (runStart > 0 && !URL_STOP_CHAR_RE.test(body[runStart - 1])) runStart -= 1;
    let runEnd = pos;
    while (runEnd < body.length && !URL_STOP_CHAR_RE.test(body[runEnd])) runEnd += 1;
    const info = {
      start: runStart,
      end: runEnd,
      idx: runEnd - runStart > 256 ? buildRunIndex(body, runStart, runEnd) : null,
    };
    let insertAt = 0;
    while (insertAt < runRecords.length && runRecords[insertAt].start < runStart) insertAt += 1;
    runRecords.splice(insertAt, 0, info);
    return info;
  }

  function rawIncludesSlash(startAbs, rawEndAbs, runInfo) {
    if (runInfo && runInfo.idx && startAbs >= runInfo.idx.rs && rawEndAbs <= runInfo.idx.re) {
      return runInfo.idx.nextSlash[startAbs - runInfo.idx.rs] < rawEndAbs;
    }
    for (let i = startAbs; i < rawEndAbs; i += 1) {
      if (body.charCodeAt(i) === 47) return true;
    }
    return false;
  }

  function rawStartsWithWww(rawStartAbs, rawEndAbs) {
    if (rawEndAbs - rawStartAbs < 4) return false;
    return body.slice(rawStartAbs, rawStartAbs + 4).toLowerCase() === 'www.';
  }

  function makeMatch(rawStartAbs, rawEndAbs, startAbs, priority, isScheme, initialBare) {
    const email =
      priority === 1 ||
      (!isScheme &&
        startAbs > 0 &&
        body[startAbs - 1] === '@' &&
        !rawIncludesSlash(rawStartAbs, rawEndAbs, getRunInfo(rawStartAbs)));
    const bare = initialBare && !(email && rawStartsWithWww(rawStartAbs, rawEndAbs));
    return {
      start: startAbs,
      end: rawEndAbs,
      rawStart: rawStartAbs,
      rawEnd: rawEndAbs,
      bare,
      email,
      priority,
      isScheme,
      seq: nextSeq++,
    };
  }

  function findNextStopLocal(text, fromLocal) {
    URL_STOP_G.lastIndex = fromLocal;
    const m = URL_STOP_G.exec(text);
    URL_STOP_G.lastIndex = 0;
    return m ? m.index : text.length;
  }

  function nextForPattern(p, from, limit, mode) {
    if (from >= limit) return undefined;
    let text;
    let base;
    let scanStartAbs;
    let minStartAbs;
    if (mode === 'continue') {
      text = body;
      base = 0;
      scanStartAbs = from;
      minStartAbs = from;
      limit = body.length;
    } else {
      minStartAbs = from;
      scanStartAbs = Math.max(0, from - 1);
      if (limit < body.length) {
        base = Math.max(0, Math.min(from, limit) - 3);
        text = body.slice(base, limit);
      } else {
        base = 0;
        text = body;
        limit = body.length;
      }
    }
    const localScan = Math.max(0, scanStartAbs - base);
    if (localScan >= text.length) return undefined;
    const unbounded = base === 0 && limit === body.length;

    if (p === 0) {
      const re = SCHEME_START_G;
      re.lastIndex = localScan;
      for (;;) {
        const m = re.exec(text);
        if (!m) {
          re.lastIndex = 0;
          return undefined;
        }
        const startLocal = m.index;
        const prefixEndLocal = startLocal + m[0].length;
        const startAbs = base + startLocal;
        const rawEndAbs = unbounded
          ? getRunInfo(startAbs).end
          : base + findNextStopLocal(text, prefixEndLocal);
        if (startAbs >= minStartAbs) {
          re.lastIndex = 0;
          return makeMatch(startAbs, rawEndAbs, startAbs, 0, true, false);
        }
        const rawEndLocal = rawEndAbs - base;
        re.lastIndex =
          rawEndLocal > re.lastIndex ? rawEndLocal : Math.max(re.lastIndex + 1, startLocal + 1);
        if (re.lastIndex >= text.length) {
          re.lastIndex = 0;
          return undefined;
        }
      }
    }

    if (p === 1) {
      const re = EMAIL_RE;
      re.lastIndex = localScan;
      for (;;) {
        const m = re.exec(text);
        if (!m) {
          re.lastIndex = 0;
          return undefined;
        }
        if (re.lastIndex === m.index) re.lastIndex += 1;
        const domain = m[1];
        const startLocal = m.index;
        const rawStartLocal = startLocal + m[0].length - domain.length;
        const rawEndLocal = m.index + m[0].length;
        const startAbs = base + startLocal;
        if (startAbs >= minStartAbs) {
          re.lastIndex = 0;
          return makeMatch(
            base + rawStartLocal,
            base + rawEndLocal,
            startAbs,
            1,
            false,
            true,
          );
        }
      }
    }

    if (p === 2) {
      const re = base > 0 ? WWW_START_NO_CARET_G : WWW_START_G;
      re.lastIndex = localScan;
      for (;;) {
        const m = re.exec(text);
        if (!m) {
          re.lastIndex = 0;
          return undefined;
        }
        const prefixLen = m[0].length - m[1].length;
        const startLocal = m.index + prefixLen;
        const wwwEndLocal = startLocal + m[1].length;
        const startAbs = base + startLocal;
        const rawEndAbs = unbounded
          ? getRunInfo(startAbs).end
          : base + findNextStopLocal(text, wwwEndLocal);
        if (startAbs >= minStartAbs) {
          re.lastIndex = 0;
          return makeMatch(startAbs, rawEndAbs, startAbs, 2, false, false);
        }
        const rawEndLocal = rawEndAbs - base;
        re.lastIndex =
          rawEndLocal > re.lastIndex ? rawEndLocal : Math.max(re.lastIndex + 1, startLocal + 1);
        if (re.lastIndex >= text.length) {
          re.lastIndex = 0;
          return undefined;
        }
      }
    }

    const re = BARE_HOST_HEAD_G;
    re.lastIndex = localScan;
    for (;;) {
      const m = re.exec(text);
      if (!m) {
        re.lastIndex = 0;
        return undefined;
      }
      const rawLocal = m[1] !== undefined ? m[1] : m[3];
      const delim = m[1] !== undefined ? m[2] : m[4];
      const startLocal = m.index;
      const headEndLocal = startLocal + rawLocal.length;
      const startAbs = base + startLocal;
      let rawEndAbs;
      if (delim) {
        rawEndAbs = unbounded
          ? getRunInfo(startAbs).end
          : base + findNextStopLocal(text, headEndLocal);
      } else {
        rawEndAbs = base + headEndLocal;
      }
      if (startAbs >= minStartAbs) {
        re.lastIndex = 0;
        return makeMatch(startAbs, rawEndAbs, startAbs, 3, false, true);
      }
      const rawEndLocal = rawEndAbs - base;
      re.lastIndex =
        rawEndLocal > re.lastIndex ? rawEndLocal : Math.max(re.lastIndex + 1, startLocal + 1);
      if (re.lastIndex >= text.length) {
        re.lastIndex = 0;
        return undefined;
      }
    }
  }

  /** @type {any[]} */
  const heap = [];
  function queueLess(a, b) {
    return a.start - b.start || a.priority - b.priority || a.seq - b.seq;
  }
  function heapPush(match) {
    heap.push(match);
    let i = heap.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!queueLess(heap[i], heap[parent])) break;
      const tmp = heap[i];
      heap[i] = heap[parent];
      heap[parent] = tmp;
      i = parent;
    }
  }
  function heapPop() {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length && last) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const left = i * 2 + 1;
        const right = left + 1;
        let smallest = i;
        if (left < heap.length && queueLess(heap[left], heap[smallest])) smallest = left;
        if (right < heap.length && queueLess(heap[right], heap[smallest])) smallest = right;
        if (smallest === i) break;
        const tmp = heap[i];
        heap[i] = heap[smallest];
        heap[smallest] = tmp;
        i = smallest;
      }
    }
    return top;
  }

  /** @type {any[]} */
  const cursors = [null, null, null, null];
  const cursorFrom = [0, 0, 0, 0];
  const cursorContinue = [false, false, false, false];
  const skippedSpanEnd = [0, 0, 0, 0];
  let consumedEnd = 0;

  for (;;) {
    for (let p = 0; p < 4; p += 1) {
      for (;;) {
        if (cursors[p] === undefined) break;
        if (cursors[p] === null) {
          const mode = cursorContinue[p] ? 'continue' : 'fresh';
          const fetched = nextForPattern(p, cursorFrom[p], body.length, mode);
          cursorContinue[p] = false;
          cursors[p] = fetched === undefined ? undefined : fetched;
          if (cursors[p] === undefined) break;
        }
        const current = cursors[p];
        if (current.start >= consumedEnd) break;
        skippedSpanEnd[p] = Math.max(skippedSpanEnd[p], current.end);
        cursors[p] = null;
        cursorContinue[p] = true;
        cursorFrom[p] = current.end;
      }
    }

    while (heap.length && heap[0].start < consumedEnd) {
      const stale = heapPop();
      skippedSpanEnd[stale.priority] = Math.max(skippedSpanEnd[stale.priority], stale.end);
    }

    /** @type {any} */
    let best = null;
    let selectedCursor = -1;
    for (let p = 0; p < 4; p += 1) {
      const current = cursors[p];
      if (current === undefined) continue;
      if (
        best === null ||
        current.start < best.start ||
        (current.start === best.start && current.priority < best.priority)
      ) {
        best = current;
        selectedCursor = p;
      }
    }
    if (heap.length) {
      const queued = heap[0];
      if (
        best === null ||
        queued.start < best.start ||
        (queued.start === best.start && queued.priority < best.priority)
      ) {
        best = heapPop();
        selectedCursor = -1;
      }
    }
    if (best === null) break;

    const runInfoForRaw = getRunInfo(best.rawStart);
    const runIdx = runInfoForRaw.idx && best.end === runInfoForRaw.end ? runInfoForRaw.idx : null;
    const { text, hasMalformedTail } = stripTrailInfoFast(body, best.rawStart, best.end, runIdx);
    const url = parseHttpUrl(text);
    if (!url) {
      if (best.isScheme) {
        const runInfoForStart = getRunInfo(best.start);
        const schemeIdx =
          runInfoForStart.idx && best.end === runInfoForStart.end ? runInfoForStart.idx : null;
        const tailOffset = unparsedSchemeTailOffsetFast(body, best.start, best.end, schemeIdx);
        if (tailOffset > 0) {
          consumedEnd = best.end;
          if (unparsedTails) {
            unparsedTails.push({ start: best.start + tailOffset, end: best.end });
          }
        }
      }
      if (selectedCursor !== -1) {
        skippedSpanEnd[selectedCursor] = Math.max(skippedSpanEnd[selectedCursor], best.end);
        cursors[selectedCursor] = null;
        cursorContinue[selectedCursor] = true;
        cursorFrom[selectedCursor] = best.end;
      }
      continue;
    }
    if (best.bare && !best.email && !isValidBareHostname(url)) {
      if (selectedCursor !== -1) {
        skippedSpanEnd[selectedCursor] = Math.max(skippedSpanEnd[selectedCursor], best.end);
        cursors[selectedCursor] = null;
        cursorContinue[selectedCursor] = true;
        cursorFrom[selectedCursor] = best.end;
      }
      continue;
    }
    const end = best.rawStart + text.length;
    const rawEnd = hasMalformedTail ? best.end : end;
    add({
      url,
      bare: best.bare,
      email: best.email,
      start: best.start,
      end,
      rawEnd,
    });
    consumedEnd = hasMalformedTail ? best.end : end;
    if (!hasMalformedTail && end < best.end) {
      const fullRunEnd = runInfoForRaw.end;
      for (let p = 0; p < 4; p += 1) {
        const cur = cursors[p];
        if (cur === undefined && skippedSpanEnd[p] <= end) continue;
        if (cur && cur.start >= end && skippedSpanEnd[p] <= end) continue;
        const effSkipped =
          cur && cur.start < end ? Math.max(skippedSpanEnd[p], cur.end) : skippedSpanEnd[p];
        if (best.end >= fullRunEnd && best.end >= effSkipped) {
          cursors[p] = null;
          cursorContinue[p] = false;
          cursorFrom[p] = end;
          skippedSpanEnd[p] = end;
        } else {
          let pos = end;
          while (pos < best.end) {
            const bm = nextForPattern(p, pos, best.end, 'fresh');
            if (!bm) break;
            heapPush(bm);
            pos = Math.max(pos + 1, bm.end);
          }
        }
      }
      if (selectedCursor !== -1 && cursors[selectedCursor] === best) {
        skippedSpanEnd[selectedCursor] = Math.max(skippedSpanEnd[selectedCursor], best.end);
        cursors[selectedCursor] = null;
        cursorContinue[selectedCursor] = true;
        cursorFrom[selectedCursor] = best.end;
      }
    } else if (selectedCursor !== -1) {
      skippedSpanEnd[selectedCursor] = Math.max(skippedSpanEnd[selectedCursor], best.end);
      cursors[selectedCursor] = null;
      cursorContinue[selectedCursor] = true;
      cursorFrom[selectedCursor] = best.end;
    }
  }
  return found;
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
