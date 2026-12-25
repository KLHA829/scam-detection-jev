// @ts-check
'use strict';

const psl = require('psl');
const {
  loadFeedHosts,
  hostMatchesFeed,
  loadMaliciousHosts,
  hostMatchesMalicious,
  matchMaliciousHostInCandidates,
  hostnameOf,
} = require('./malicious-hosts');
const {
  COMMON_TLDS,
  EMAIL_RE,
  SCHEME_PREFIX_SRC,
  SCHEME_PREFIX_RE,
  isValidPort,
  normalizeForUrlScan,
  normalizeIdeographicHosts,
  extractUrlCandidatesFromNormalized,
  extractUrlCandidates,
  extractUrls,
} = require('./url-extract');
const {
  ALLOWED_SUFFIXES,
  PUBLIC_HOST_SUFFIXES,
  BRANDS,
  isAllowlistedHost,
  userinfoLooksLikeBrand,
  isLookalike,
  lookalikeMatchKind,
} = require('./lookalike');

const MASK_TOKEN_RE = /<(?:[A-Z]+_\d+|PII)>/;

const COMMON_TLD_SET = new Set(COMMON_TLDS);

const SHORTENER_HOSTS = [
  'bit.ly',
  'bitly.com',
  'tinyurl.com',
  'reurl.cc',
  't.co',
  'shorturl.at',
  'cutt.ly',
  'rb.gy',
  'is.gd',
  'v.gd',
  'ow.ly',
  'buff.ly',
  'goo.gl',
  'tiny.cc',
  's.id',
  'rebrand.ly',
  'pse.is',
  'lihi.cc',
  'ppt.cc',
  't.cn',
  'j.mp',
  'lnkd.in',
  'db.tt',
  'mcaf.ee',
  'adf.ly',
  'shorte.st',
];

function isShortLinkHost(hostname) {
  return Boolean(hostMatchesMalicious(hostname, SHORTENER_HOSTS));
}

function shortLinkMatchInCandidates(candidates) {
  for (const { url, email } of candidates) {
    if (email) continue;
    const matched = hostMatchesMalicious(url.hostname, SHORTENER_HOSTS);
    if (matched) return matched;
  }
  return null;
}

function shortLinkHitInText(text) {
  const candidates = extractUrlCandidates(text == null ? '' : String(text));
  return Boolean(shortLinkMatchInCandidates(candidates));
}

const SCHEME_ANYWHERE_RE = new RegExp(SCHEME_PREFIX_SRC, 'gi');

const OFFICIAL_LEAD_RE = new RegExp(String.raw`^(?:(${SCHEME_PREFIX_SRC})(?:[^/\\?#@\s]*@)?|[^/?#@\s]*@)?`, 'i');

function matchMaliciousHostInText(text, options = {}) {
  return matchMaliciousHostInCandidates(extractUrlCandidates(text), options);
}

function hasCommonTld(host) {
  const tld = hostnameOf(host).split('.').filter(Boolean).at(-1);
  return Boolean(tld && (/^[a-z]{2}$/.test(tld) || COMMON_TLD_SET.has(tld)));
}

function heuristicEnabled(env = process.env) {
  const v = env.HEURISTIC_ENABLED;
  if (v == null || v === '') return true;
  return v !== '0' && String(v).toLowerCase() !== 'false';
}

/**
 * Link rules: maintained malicious-host list, then brand lookalike.
 * All hits go through masked LLM review; no link rule archives without AI.
 * Text tropes (OTP, 轉數快, 封號, 順豐清關) and short links go to masked AI review.
 */
function matchObviousScam(text, env = process.env) {
  if (!heuristicEnabled(env)) {
    return { hit: false, id: null, archiveReason: null };
  }
  return matchLinkScam(text);
}

function isCuratedMaliciousHit(heuristic) {
  return Boolean(
    heuristic &&
      heuristic.hit &&
      (heuristic.id === 'malicious_host' || heuristic.id === 'malicious_email_host'),
  );
}

function rawHostOfCandidate(raw, body, mapStart, mapEnd, candidate) {
  const candidateText = body.slice(candidate.start, candidate.end);
  const parts = authorityPartsInCandidate(candidateText, { email: candidate.email });
  if (!parts) return null;
  const hostStart = candidate.start + parts.hostStart;
  const hostEnd = candidate.start + parts.hostEnd;
  if (hostStart < 0 || hostEnd <= hostStart || hostEnd > mapEnd.length) return null;
  const start = mapStart[hostStart];
  const end = mapEnd[hostEnd - 1];
  if (!Number.isInteger(start) || !Number.isInteger(end) || end <= start) return null;
  return raw.slice(start, end);
}

function matchLinkScam(text) {
  const raw = text == null ? '' : String(text);
  const { body, mapStart, mapEnd } = normalizeForUrlScan(raw);
  if (!body.trim()) return { hit: false, id: null, archiveReason: null };
  const candidates = extractUrlCandidatesFromNormalized(body);
  if (!candidates.length) return { hit: false, id: null, archiveReason: null };
  const malicious = matchMaliciousHostInCandidates(candidates);
  if (malicious.hit) return malicious;
  const lookalike = candidates.find((candidate) => {
    if (candidate.bare && !hasCommonTld(candidate.url.hostname)) return false;
    if (isLookalike(candidate.url)) return true;
    const host = hostnameOf(candidate.url.hostname);
    if (!isAllowlistedHost(host)) return false;
    const rawHost = rawHostOfCandidate(raw, body, mapStart, mapEnd, candidate);
    // Ideographic full stops are an expected way to write an official host; any
    // other rewrite (full-width/confusable, zero-width, defanged) is not vouched.
    // A trailing root dot is the same FQDN, not a rewrite.
    return (
      rawHost != null &&
      rawHost.toLowerCase().replace(/[。｡]/g, '.').replace(/\.$/, '') !== host
    );
  });
  if (lookalike) {
    return {
      hit: true,
      id: 'lookalike_domain',
      archiveReason: null,
      matchKind: lookalikeMatchKind(lookalike),
    };
  }
  // Weakest signal last: a feed hit never preempts curated or lookalike hits, so
  // review cards keep the more specific explanation.
  const feedMatched = feedHostMatchInCandidates(candidates);
  if (feedMatched) {
    return { hit: true, id: 'threat_feed_host', matchedHost: feedMatched, archiveReason: null };
  }
  return { hit: false, id: null, matchedHost: null, archiveReason: null };
}

/**
 * First host in the candidates on the PhishTank snapshot, if any. A feed hit is
 * review evidence only — it never archives or blocks by itself, so a filtering
 * mistake in a third-party feed cannot cost a legitimate chat.
 */
function feedHostMatchInCandidates(candidates, options = {}) {
  try {
    const feedHosts = options.feedHosts !== undefined ? options.feedHosts : loadFeedHosts();
    if (!feedHosts.length) return null;
    for (const { url, email } of candidates) {
      if (email) continue;
      if (isShortLinkHost(url.hostname)) continue;
      const matched = hostMatchesFeed(url.hostname, feedHosts);
      if (matched) return matched;
    }
  } catch {
    return null;
  }
  return null;
}

function feedHostHitsInText(text, options = {}) {
  const candidates = extractUrlCandidates(text == null ? '' : String(text));
  return feedHostMatchInCandidates(candidates, options);
}

/**
 * A mask token inside the same URL authority means masking may have destroyed the
 * original host boundary. Tokens before an `@` are userinfo/email localpart and do
 * not affect that boundary; tokens after a `/`, `?` or `#` are path/query content.
 */
function authorityHasMaskToken(raw, wordStart, wordEnd, hostStart, hostEnd) {
  const beforeHost = raw.slice(wordStart, hostStart);
  const lastScheme = [...beforeHost.matchAll(SCHEME_ANYWHERE_RE)].pop();
  const authorityStart = lastScheme ? wordStart + lastScheme.index + lastScheme[0].length : wordStart;
  // The scan stops at the first strong delimiter: whitespace, quotes,
  // brackets or CJK. A mask token glued behind authority remnants (`.`, `_`)
  // still counts — but a token after the closing quote of a cited link does
  // not, because the quote already proves the host boundary in the original.
  let authorityEnd = wordEnd;
  for (let i = authorityStart; i < raw.length && i < wordEnd + 64; i += 1) {
    const ch = raw[i];
    if (/[\s\]\u3000[「」『』“”"'〈〉《》(){}，。、；：！？\u3400-\u9fff\uf900-\ufaff]/.test(ch)) {
      authorityEnd = Math.min(authorityEnd, i);
      break;
    }
  }
  for (const mark of ['/', '?', '#']) {
    const at = raw.indexOf(mark, authorityStart);
    if (at >= 0 && at < authorityEnd) authorityEnd = at;
  }
  const authorityBeforeHost = raw.slice(authorityStart, hostStart);
  const afterLastAt = authorityBeforeHost.slice(authorityBeforeHost.lastIndexOf('@') + 1);
  return MASK_TOKEN_RE.test(afterLastAt) || MASK_TOKEN_RE.test(raw.slice(hostEnd, authorityEnd));
}

function officialHostTerminatesCleanly(rawAfter) {
  let rest = rawAfter;
  if (rest.startsWith('.') && (rest.length === 1 || /^[/?#\\]/.test(rest[1]))) {
    rest = rest.slice(1);
  }
  const portMatch = /^:(\d+)(?![0-9])/.exec(rest);
  if (portMatch) {
    if (!isValidPort(portMatch[1])) return false;
    rest = rest.slice(portMatch[0].length);
  }
  if (!rest) return true;
  if (/^[/?#\\]/.test(rest)) return true;
  if (/^"(?=$|[,}\]])/.test(rest)) return true;
  if (/^[),.;!?>'"，。｡！？、；：”’」』】》〉）］｝*_~\x60}\]]+$/.test(rest)) return true;
  if (/^[…—–·]+$/.test(rest)) return true;
  if (
    /^[，。｡！？、；：」』】》〉”’）］｝,!;:)…—–·>][\u3400-\u9fff\uf900-\ufaff，。｡！？、；：」』】》〉”’‘“（）【】《》〈〉—–…·）］｝,!;:)>]+$/.test(
      rest,
    )
  ) {
    return true;
  }
  return false;
}

/**
 * Where each link to a brand's own domain (the allowlist) names that domain, as offsets into
 * `text`. A link is left out unless `text` has the domain at exactly that place, so the offsets
 * never cover anything but the domain.
 */
function officialHosts(text) {
  const raw = String(text || '');
  const found = [];
  const emailLocalSpans = [];
  for (const match of raw.matchAll(EMAIL_RE)) {
    const localEnd = match.index + match[0].length - match[1].length - 1;
    if (localEnd > match.index) emailLocalSpans.push({ start: match.index, end: localEnd });
  }
  // Each word is normalised on its own, so a `…` elsewhere in the message cannot move a domain.
  for (const word of raw.matchAll(/\S+/g)) {
    const wordEnd = word.index + word[0].length;
    const body = normalizeIdeographicHosts(word[0]);
    if (!/[.@:]/.test(body)) continue;
    for (const { url, start, end } of extractUrlCandidates(body, false)) {
      const host = url.hostname.replace(/\.$/, '');
      if (!isAllowlistedHost(host) || userinfoLooksLikeBrand(url)) continue;
      const prefix = OFFICIAL_LEAD_RE.exec(body.slice(start, end));
      if (!prefix) continue;
      const [lead, scheme] = prefix;
      const at = word.index + start + lead.length;
      const until = at + host.length;
      const rawAfter = raw.slice(until, wordEnd);
      // In `https://whatsapp.com。x@evil.com` or `"chan payme.hsbc"@gmail.com` the brand is only part of a login or email.
      const login = (scheme ? /^[^\s/?#\\"]*@/ : /^["\w.+。｡．-]*@/).test(rawAfter);
      const inQuotedEmail =
        /^(?:[^"\\\s]|\\.)*"@/.test(rawAfter) ||
        emailLocalSpans.some((span) => at < span.end && until > span.start);
      const exact = raw.slice(at, until).toLowerCase() === host;
      // A host glued to a mask token (`<PII_1>`), or separated from one only by
      // authority remnants such as `.` or `_`, is not vouched: masking ate the
      // original boundary, so the masked text cannot prove the host was official.
      const maskedAuthority = authorityHasMaskToken(raw, word.index, wordEnd, at, until);
      if (
        exact &&
        !login &&
        !inQuotedEmail &&
        !maskedAuthority &&
        raw[at - 1] !== '>' &&
        raw[until] !== '<' &&
        !/[a-z0-9._-]/i.test(raw[at - 1] || '') &&
        officialHostTerminatesCleanly(rawAfter)
      ) {
        found.push({ host, start: at, end: until });
      }
    }
  }
  return found;
}

function authorityPartsInCandidate(raw, { email = false } = {}) {
  if (email) {
    const at = raw.lastIndexOf('@');
    if (at < 0 || at + 1 >= raw.length) return null;
    return {
      userinfoStart: 0,
      userinfoEnd: at,
      hostStart: at + 1,
      hostEnd: raw.length,
      authorityEnd: raw.length,
    };
  }
  const scheme = SCHEME_PREFIX_RE.exec(raw);
  const authorityStart = scheme ? scheme[0].length : 0;
  let authorityEnd = raw.length;
  for (const delimiter of ['/', '\\', '?', '#']) {
    const at = raw.indexOf(delimiter, authorityStart);
    if (at >= 0 && at < authorityEnd) authorityEnd = at;
  }
  const authority = raw.slice(authorityStart, authorityEnd);
  const userinfoEndRel = authority.lastIndexOf('@');
  const userinfoEnd = userinfoEndRel >= 0 ? authorityStart + userinfoEndRel : authorityStart;
  const hostStart = userinfoEndRel >= 0 ? userinfoEnd + 1 : authorityStart;
  if (hostStart >= authorityEnd) return null;
  let hostEnd = authorityEnd;
  if (raw[hostStart] === '[') {
    const close = raw.indexOf(']', hostStart + 1);
    if (close >= 0 && close < authorityEnd) hostEnd = close + 1;
  } else {
    const port = raw.indexOf(':', hostStart);
    if (port >= 0 && port < authorityEnd) hostEnd = port;
  }
  return hostEnd > hostStart
    ? { userinfoStart: authorityStart, userinfoEnd, hostStart, hostEnd, authorityEnd }
    : null;
}

function normalizeSpanText(raw, options = {}) {
  if (options.normalized) return options.normalized;
  return normalizeForUrlScan(raw);
}

function nestedTailCandidateIsHost(candidate) {
  if (!candidate || !candidate.bare) return true;
  const host = hostnameOf(candidate.url.hostname);
  if (isAllowlistedHost(host)) return true;
  const parsed = psl.parse(host);
  return (
    psl.isValid(host) ||
    Boolean(!('error' in parsed) && parsed.listed && parsed.tld === host && host.includes('.'))
  );
}

/**
 * Character ranges containing non-official URL/email hosts. Unknown domains are
 * not personal data, but they are still unsafe prompt content: keep only a
 * device-vouched official domain readable and mask everything else locally.
 */
function nonOfficialHostSpans(text, options = {}) {
  const raw = String(text || '');
  if (!raw.trim()) return [];
  const { body, mapStart, mapEnd } = normalizeSpanText(raw, options);
  const official = officialHosts(raw);
  const spans = [];

  /** @type {Array<{ start: number, end: number }>} */
  const unparsedTails = [];
  const stack = extractUrlCandidatesFromNormalized(body, false, unparsedTails);
  function pushNested(slice, offset, skipOfficial = true) {
    /** @type {Array<{ start: number, end: number }>} */
    const nestedUnparsed = [];
    for (const nested of extractUrlCandidatesFromNormalized(slice, false, nestedUnparsed)) {
      stack.push({
        ...nested,
        start: offset + nested.start,
        end: offset + nested.end,
        rawEnd: offset + (nested.rawEnd || nested.end),
        maskHost: nestedTailCandidateIsHost(nested),
        skipOfficial,
      });
    }
    for (const tail of nestedUnparsed) {
      if (tail.start < tail.end) {
        pushNested(slice.slice(tail.start, tail.end), offset + tail.start, skipOfficial);
      }
    }
  }
  for (const tail of unparsedTails) {
    if (tail.start < tail.end) {
      pushNested(body.slice(tail.start, tail.end), tail.start);
    }
  }

  while (stack.length) {
    const cand = stack.pop();
    const candidateText = body.slice(cand.start, cand.end);
    const parts = authorityPartsInCandidate(candidateText, { email: cand.email });
    if (!parts) continue;
    const hostStart = cand.start + parts.hostStart;
    const hostEnd = cand.start + parts.hostEnd;
    if (
      cand.maskHost !== false &&
      hostStart >= 0 &&
      hostEnd > hostStart &&
      hostStart < mapStart.length &&
      hostEnd <= mapEnd.length
    ) {
      const start = mapStart[hostStart];
      const end = mapEnd[hostEnd - 1];
      const officialOverlap = official.some((hit) => start < hit.end && end > hit.start);
      if (end > start && (cand.skipOfficial || !officialOverlap)) {
        spans.push({ start, end, label: 'url_host' });
      }
    }
    if (cand.email) {
      if (
        candidateText[0] === '"' &&
        parts.userinfoEnd >= 2 &&
        candidateText[parts.userinfoEnd - 1] === '"'
      ) {
        pushNested(candidateText.slice(1, parts.userinfoEnd - 1), cand.start + 1);
      }
      continue;
    }
    if (parts.userinfoEnd > parts.userinfoStart) {
      pushNested(
        candidateText.slice(parts.userinfoStart, parts.userinfoEnd),
        cand.start + parts.userinfoStart,
      );
    }
    const tailStart = cand.start + parts.authorityEnd;
    const tailEnd = Math.max(cand.end, cand.rawEnd || cand.end);
    if (tailStart < tailEnd) {
      pushNested(body.slice(tailStart, tailEnd), tailStart);
    }
  }
  return spans;
}

/**
 * Character ranges in `text` that contain a curated malicious host (URL or email),
 * so outbound LLM prompts mask listed hostnames with XXX instead of disclosing them.
 */
function curatedMaliciousSpans(text, options = {}) {
  const raw = String(text || '');
  if (!raw.trim()) return [];
  const hosts =
    options.hosts ||
    loadMaliciousHosts(options.dataPath || process.env.MALICIOUS_HOSTS_PATH);
  if (!hosts.length) return [];

  const { body, mapStart, mapEnd } = normalizeSpanText(raw, options);
  const spans = [];
  for (const cand of extractUrlCandidatesFromNormalized(body, false)) {
    if (!hostMatchesMalicious(cand.url.hostname, hosts)) continue;
    if (cand.start < 0 || cand.end <= cand.start || cand.end > mapEnd.length) continue;
    const start = mapStart[cand.start];
    let end = mapEnd[cand.end - 1];
    const cjkStop = raw.slice(start, end).search(/[，；！？、（）「」『』【】]/);
    if (cjkStop > 0) {
      const trimmed = raw.slice(start, start + cjkStop);
      if (extractUrlCandidates(trimmed, false).some((c) => hostMatchesMalicious(c.url.hostname, hosts))) {
        end = start + cjkStop;
      }
    }
    if (end > start) {
      spans.push({ start, end, label: 'malicious_host', replacement: 'XXX' });
    }
  }
  return spans;
}

module.exports = {
  ALLOWED_SUFFIXES,
  PUBLIC_HOST_SUFFIXES,
  BRANDS,
  COMMON_TLDS,
  SHORTENER_HOSTS,
  isShortLinkHost,
  shortLinkMatchInCandidates,
  shortLinkHitInText,
  extractUrlCandidates,
  extractUrls,
  hostnameOf,
  isAllowlistedHost,
  isLookalike,
  officialHosts,
  nonOfficialHostSpans,
  curatedMaliciousSpans,
  heuristicEnabled,
  isCuratedMaliciousHit,
  matchObviousScam,
  matchLinkScam,
  matchMaliciousHostInText,
  feedHostMatchInCandidates,
  feedHostHitsInText,
};
