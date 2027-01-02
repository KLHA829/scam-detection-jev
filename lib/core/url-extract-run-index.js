// @ts-check
'use strict';

/** Run-index helpers and linear cursor scan for URL candidate extraction. */

const SCHEME_PREFIX_SRC = String.raw`https?:[/\\]+`;

const NON_CJK_LETTER_M_SRC = String.raw`(?![\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af])[\p{L}\p{M}]`;

const NON_CJK_NON_ASCII_LETTER_SRC = String.raw`(?!(?:[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]|[\x00-\x7f]))[\p{L}\p{M}]`;

const NON_CJK_UNICODE_TLD_SRC = String.raw`(?=(?:${NON_CJK_LETTER_M_SRC})*${NON_CJK_NON_ASCII_LETTER_SRC})(?:${NON_CJK_LETTER_M_SRC}){2,}`;

const TRAIL_PUNCT = new Set("),.;!?，。｡！？、”’」』*_~`}'");

// The label class already admits `.`, so a single run ending in `.` matches the same
// strings as `(?:…+\.)+` without exponential backtracking on inputs like `www.www.www.…`.
const HOST_ONLY_PREFIX_SRC = String.raw`[^/?#@\s,;!():[\]|^\\”’“‘—–·~&]+\.(?:xn--[a-z0-9-]+|[a-z]{2,}|${NON_CJK_UNICODE_TLD_SRC})`;

const HOST_PREFIX_SRC = String.raw`${HOST_ONLY_PREFIX_SRC}(?::\d+)?`;

const PORT_HOST_PREFIX_SRC = String.raw`[^/?#@\s,;!():[\]|^\\”’“‘—–·~&]+\.(?:xn--[a-z0-9-]+|[a-z]{2,}|[\p{L}\p{M}]{2,})`;

const CJK_CHAR_SRC = String.raw`\u3400-\u9fff\uf900-\ufaff`;

const GLUED_PUNCT_SRC = String.raw`(?:[,;!()”’“‘—–·~&]|\.{2,})`;

const SCHEME_PREFIX_Y = new RegExp(SCHEME_PREFIX_SRC, 'iy');
const IPV6_PORT_Y = /(\[[^\]]+]):(\d+)/y;
const PORT_COMMA_LINK_Y = new RegExp(String.raw`(${HOST_ONLY_PREFIX_SRC}):(\d+),`, 'iuy');
const PORT_COMMA_LOOKAHEAD_Y = new RegExp(
  String.raw`(?:https?:|${HOST_ONLY_PREFIX_SRC}|www\.)`,
  'iuy',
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

// Keep a glued `http://` or `https://` tail out of an email or bare-host match so the
// real scheme URL behind it is still scanned (e.g. `a@b.1https://evil.com`).
function trimGluedSchemeEnd(body, start, end) {
  if (end >= body.length || body[end] !== ':') return end;
  const next = body[end + 1];
  if (next !== '/' && next !== '\\') return end;
  const tail = body.slice(Math.max(start, end - 5), end).toLowerCase();
  if (tail.endsWith('https') && end - 5 > start) return end - 5;
  if (tail.endsWith('http') && end - 4 > start) return end - 4;
  return end;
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
  const m = execStickyAt(PORT_COMMA_LOOKAHEAD_Y, body, pos, authLimit);
  if (!m) return false;
  if (m.end === authLimit) return true;
  const c = body[m.end];
  return c === '/' || c === '?' || c === '#' || c === '\\';
}

function buildRunIndex(body, rs, re) {
  const len = re - rs;
  const openPref = new Int32Array(len + 1);
  const closePref = new Int32Array(len + 1);
  const prevAt = new Int32Array(len + 1);
  const prevDot = new Int32Array(len + 1);
  const prevDotRunStart = new Int32Array(len + 1);
  const prevDotRunEnd = new Int32Array(len + 1);
  prevAt[0] = -1;
  prevDot[0] = -1;
  prevDotRunStart[0] = -1;
  prevDotRunEnd[0] = -1;
  let lastDot = -1;
  let dotRunStart = -1;
  let lastDotRunStart = -1;
  let lastDotRunEnd = -1;
  for (let i = 0; i < len; i += 1) {
    const abs = rs + i;
    const c = body[abs];
    openPref[i + 1] = openPref[i] + (c === '[' ? 1 : 0);
    closePref[i + 1] = closePref[i] + (c === ']' ? 1 : 0);
    prevAt[i + 1] = c === '@' ? abs : prevAt[i];
    if (c === '.') {
      lastDot = abs;
      if (dotRunStart === -1) dotRunStart = abs;
    } else {
      if (dotRunStart !== -1 && abs - dotRunStart >= 2) {
        lastDotRunStart = dotRunStart;
        lastDotRunEnd = abs;
      }
      dotRunStart = -1;
    }
    prevDot[i + 1] = lastDot;
    prevDotRunStart[i + 1] = lastDotRunStart;
    prevDotRunEnd[i + 1] = lastDotRunEnd;
  }
  if (dotRunStart !== -1 && re - dotRunStart >= 2) {
    lastDotRunStart = dotRunStart;
    lastDotRunEnd = re;
    prevDotRunStart[len] = lastDotRunStart;
    prevDotRunEnd[len] = lastDotRunEnd;
  }
  const nextDelim = new Int32Array(len + 1);
  const nextDirectCjkStop = new Int32Array(len + 1);
  const nextSlash = new Int32Array(len + 1);
  const nextCjk = new Int32Array(len + 1);
  const nextCaptionStop = new Int32Array(len + 1);
  const nextContBreak = new Int32Array(len + 1);
  const nextForbiddenHost = new Int32Array(len + 1);
  const nextNotGluedFiller = new Int32Array(len + 1);
  nextDelim[len] = re;
  nextDirectCjkStop[len] = re;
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
    nextDirectCjkStop[i] =
      c === '.' || c === '/' || c === '?' || c === '#' || c === '\\'
        ? abs
        : nextDirectCjkStop[i + 1];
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
    prevDot,
    prevDotRunStart,
    prevDotRunEnd,
    nextDelim,
    nextDirectCjkStop,
    nextSlash,
    nextCjk,
    nextCaptionStop,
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

function stripTrailInfoFast(body, start, runEnd, runIdx, deps) {
  const { isValidPort, continuesDomainAfterGlue, trimTrailingPunct, parseHttpUrl, stripTrailInfo } =
    deps;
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
        const continues =
          runIdx.nextContBreak[tokenStart + 1 - rs] >= authLimit &&
          continuesDomainAfterGlue(
            body.slice(hostStart, authLimit),
            body.slice(tokenStart, authLimit),
          );
        if (!continues) {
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
      const dotRunStart = runIdx.prevDotRunStart[coreEnd - rs];
      const dotRunEnd = runIdx.prevDotRunEnd[coreEnd - rs];
      if (
        dotRunStart > hostStart &&
        dotRunEnd <= coreEnd &&
        runIdx.prevDot[coreEnd - rs] === dotRunEnd - 1 &&
        runIdx.prevAt[coreEnd - rs] < dotRunStart
      ) {
        const captionPrefix = execStickyAt(HOST_PREFIX_Y, body, hostStart, dotRunStart);
        if (captionPrefix && captionPrefix.end === dotRunStart) {
          return {
            text: trimTrailingPunct(body.slice(start, dotRunStart)),
            hasMalformedTail: false,
          };
        }
      }
      const direct = execStickyAt(GLUED_DIRECT_CJK_Y, body, hostStart, coreEnd);
      if (direct) {
        const cjkPos = direct.end - direct.match[2].length;
        if (runIdx.nextDirectCjkStop[cjkPos - rs] >= coreEnd) {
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

function unparsedSchemeTailOffsetFast(body, start, runEnd, runIdx, deps) {
  const { unparsedSchemeTailOffset } = deps;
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

/**
 * @param {string} body
 * @param {any} deps
 * @param {boolean} [deduplicate]
 * @param {Array<{ start: number, end: number }>} [unparsedTails]
 */
function extractUrlCandidatesFromNormalized(body, deps, deduplicate = true, unparsedTails) {
  const {
    URL_STOP_CHAR_RE,
    URL_STOP_G,
    SCHEME_START_G,
    EMAIL_RE,
    WWW_START_G,
    WWW_START_NO_CARET_G,
    BARE_HOST_HEAD_G,
    isValidBareHostname,
    parseHttpUrl,
  } = deps;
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
    runRecords.splice(lo, 0, info);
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
          const rawStartAbs = base + rawStartLocal;
          const rawEndAbs = trimGluedSchemeEnd(body, rawStartAbs, base + rawEndLocal);
          return makeMatch(
            rawStartAbs,
            rawEndAbs,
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
        rawEndAbs = trimGluedSchemeEnd(body, startAbs, base + headEndLocal);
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
    return (a.start - b.start || a.priority - b.priority || a.seq - b.seq) < 0;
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

  /** @type {Array<Array<{ cur: any, from: number, cont: boolean }>>} */
  const streams = [
    [{ cur: null, from: 0, cont: false }],
    [{ cur: null, from: 0, cont: false }],
    [{ cur: null, from: 0, cont: false }],
    [{ cur: null, from: 0, cont: false }],
  ];
  const skippedSpanEnd = [0, 0, 0, 0];
  let consumedEnd = 0;

  for (;;) {
    for (let p = 0; p < 4; p += 1) {
      const list = streams[p];
      for (let i = 0; i < list.length; i += 1) {
        const st = list[i];
        while (st.cur !== undefined && (st.cur === null || st.cur.start < consumedEnd)) {
          if (st.cur === null) {
            const mode = st.cont ? 'continue' : 'fresh';
            const fetched = nextForPattern(p, st.from, body.length, mode);
            st.cont = false;
            st.cur = fetched === undefined ? undefined : fetched;
          } else {
            skippedSpanEnd[p] = Math.max(skippedSpanEnd[p], st.cur.end);
            st.from = st.cur.end;
            st.cur = null;
            st.cont = true;
          }
        }
      }
      const kept = [];
      const keys = new Set();
      for (const st of list) {
        if (st.cur === undefined) continue;
        const key = `${st.cur.start}:${st.cur.end}`;
        if (keys.has(key)) continue;
        keys.add(key);
        kept.push(st);
      }
      streams[p] = kept;
    }

    while (heap.length && heap[0].start < consumedEnd) {
      const stale = heapPop();
      skippedSpanEnd[stale.priority] = Math.max(skippedSpanEnd[stale.priority], stale.end);
    }

    /** @type {any} */
    let best = null;
    /** @type {{ p: number, st: { cur: any, from: number, cont: boolean } } | null} */
    let selectedStream = null;
    for (let p = 0; p < 4; p += 1) {
      for (const st of streams[p]) {
        const current = st.cur;
        if (
          best === null ||
          current.start < best.start ||
          (current.start === best.start && current.priority < best.priority)
        ) {
          best = current;
          selectedStream = { p, st };
        }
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
        selectedStream = null;
      }
    }
    if (best === null) break;

    function advanceSelected() {
      if (selectedStream === null) return;
      const { p, st } = selectedStream;
      skippedSpanEnd[p] = Math.max(skippedSpanEnd[p], best.end);
      st.cur = null;
      st.cont = true;
      st.from = best.end;
    }

    const runInfoForRaw = getRunInfo(best.rawStart);
    const runIdx = runInfoForRaw.idx && best.end === runInfoForRaw.end ? runInfoForRaw.idx : null;
    const { text, hasMalformedTail } = stripTrailInfoFast(
      body,
      best.rawStart,
      best.end,
      runIdx,
      deps,
    );
    const url = parseHttpUrl(text);
    if (!url) {
      if (best.isScheme) {
        const runInfoForStart = getRunInfo(best.start);
        const schemeIdx =
          runInfoForStart.idx && best.end === runInfoForStart.end ? runInfoForStart.idx : null;
        const tailOffset = unparsedSchemeTailOffsetFast(
          body,
          best.start,
          best.end,
          schemeIdx,
          deps,
        );
        if (tailOffset > 0) {
          consumedEnd = best.end;
          if (unparsedTails) {
            unparsedTails.push({ start: best.start + tailOffset, end: best.end });
          }
        }
      }
      advanceSelected();
      continue;
    }
    if (best.bare && !best.email && !isValidBareHostname(url)) {
      advanceSelected();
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
      advanceSelected();
      const fullRunEnd = runInfoForRaw.end;
      for (let p = 0; p < 4; p += 1) {
        const list = streams[p];
        let effSkipped = skippedSpanEnd[p];
        let hasBeforeEnd = false;
        for (const st of list) {
          if (st.cur && st.cur.start < end) {
            hasBeforeEnd = true;
            effSkipped = Math.max(effSkipped, st.cur.end);
          }
        }
        if (list.length === 0 && effSkipped <= end) continue;
        if (!hasBeforeEnd && effSkipped <= end) continue;
        if (best.end >= fullRunEnd && best.end >= effSkipped) {
          if (p === 0 || p === 2) {
            streams[p] = [{ cur: null, from: end, cont: false }];
            skippedSpanEnd[p] = end;
          } else {
            list.push({ cur: null, from: end, cont: false });
          }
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
    } else {
      advanceSelected();
    }
  }
  return found;
}

module.exports = {
  SCHEME_PREFIX_SRC,
  TRAIL_PUNCT,
  NON_CJK_UNICODE_TLD_SRC,
  HOST_ONLY_PREFIX_SRC,
  HOST_PREFIX_SRC,
  PORT_HOST_PREFIX_SRC,
  CJK_CHAR_SRC,
  GLUED_PUNCT_SRC,
  buildRunIndex,
  stripTrailInfoFast,
  unparsedSchemeTailOffsetFast,
  extractUrlCandidatesFromNormalized,
};
